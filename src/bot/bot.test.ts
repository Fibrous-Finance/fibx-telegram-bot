import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { Telegram, type Telegraf } from "telegraf";
import { z } from "zod";
import type { BotContext } from "./middleware/session.js";
import type { McpProcessPool } from "../mcp/pool.js";
import type { Config } from "../lib/config.js";
import { SessionStore } from "../session/store.js";
import { encrypt } from "../session/crypto.js";
import { fakeFibx, type FakeFibx } from "../testing/fake-fibx.js";

const provider = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock("../ai/providers.js", () => ({ createModel: () => provider.model }));

import { createBot } from "./bot.js";

const SECRET = "ab".repeat(32);
const RECIPIENT = "0x1111111111111111111111111111111111111111";
const SEND = { amount: "1", token: "USDC", recipient: RECIPIENT, chain: "base" };

interface Button {
	callback_data: string;
}
interface Sent {
	text: string;
	reply_markup?: { inline_keyboard: Button[][] };
}

/** The bot as it runs, with Telegram, the model and fibx played by the test. */
describe("a transaction in a chat", () => {
	let bot: Telegraf<BotContext>;
	let store: SessionStore;
	let fibx: FakeFibx;
	let model: MockLanguageModelV3;
	/** What the model says in its next steps: a call of send_tokens, or text. */
	let script: (typeof SEND | string)[];
	let sent: Sent[];
	let updateId = 0;

	const user = (id: number) => ({ id, is_bot: false, first_name: "User" });
	const chat = (id: number) => ({ id, type: "private" as const, first_name: "User" });

	const say = (text: string) =>
		bot.handleUpdate({
			update_id: ++updateId,
			message: { message_id: updateId, date: 0, from: user(42), chat: chat(42), text },
		});

	const press = (data: string, from = 42) =>
		bot.handleUpdate({
			update_id: ++updateId,
			callback_query: {
				id: "query",
				chat_instance: "chat",
				from: user(from),
				data,
				message: { message_id: 1, date: 0, chat: chat(42), text: "" },
			},
		});

	/** Waits for the nth question the bot asks, and returns what its buttons send. */
	async function question(nth: number) {
		const asked = await vi.waitFor(() => {
			const questions = sent.filter(({ reply_markup }) => reply_markup);
			expect(questions).toHaveLength(nth);
			return questions[nth - 1];
		});
		const [confirm, cancel] = asked.reply_markup!.inline_keyboard[0];
		return { text: asked.text, confirm: confirm.callback_data, cancel: cancel.callback_data };
	}

	const reply = (text: string) =>
		vi.waitFor(() => expect(sent.map((message) => message.text)).toContain(text));

	beforeEach(async () => {
		sent = [];
		script = [];
		vi.spyOn(Telegram.prototype, "callApi").mockImplementation(async (method, payload) => {
			if (method === "sendMessage") sent.push(payload as unknown as Sent);
			return { message_id: 1 } as never;
		});

		model = new MockLanguageModelV3({
			doGenerate: async () => {
				const next = script.shift() ?? "Nothing left to say";
				const content =
					typeof next === "string"
						? { type: "text" as const, text: next }
						: {
								type: "tool-call" as const,
								toolCallId: `call-${updateId}-${script.length}`,
								toolName: "send_tokens",
								input: JSON.stringify(next),
							};
				return {
					content: [content],
					finishReason: {
						unified: typeof next === "string" ? "stop" : "tool-calls",
						raw: undefined,
					},
					usage: {
						inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
						outputTokens: { total: 1, text: 1, reasoning: 0 },
					},
					warnings: [],
				};
			},
		});
		provider.model = model;

		fibx = await fakeFibx({
			send_tokens: {
				amount: z.string(),
				token: z.string().optional(),
				recipient: z.string(),
				chain: z.string(),
			},
		});
		const pool = {
			withClient: (_userId: string, turn: (client: FakeFibx["client"]) => unknown) =>
				turn(fibx.client),
		} as unknown as McpProcessPool;

		store = new SessionStore(":memory:");
		store.upsert("42", {
			provider: "openai",
			model: "a-model",
			encryptedApiKey: encrypt("key", SECRET),
			fibxAddr: null,
			history: [],
		});
		const config = {
			telegramBotToken: "1:token",
			encryptionSecret: SECRET,
			maxHistory: 20,
			rateLimitPerMinute: 1000,
		} as Config;
		bot = createBot(config, store, pool);
		bot.botInfo = { ...user(1), is_bot: true, username: "bot" } as typeof bot.botInfo;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		store.close();
	});

	it("goes out when the user presses Confirm, once, and as it was shown", async () => {
		script = [SEND, "Sent it"];

		// Telegraf fetches the next update, the press, only when this returns.
		await say("send 1 USDC to my friend");
		const { text, confirm } = await question(1);
		for (const shown of ["1 USDC", RECIPIENT, "base"]) {
			expect(text).toContain(`<code>${shown}</code>`);
		}
		expect(fibx.calls).toEqual([]);

		await press(confirm, 43);
		expect(fibx.calls).toEqual([]);

		await press(confirm);
		await press(confirm);
		await reply("Sent it");
		expect(fibx.calls).toEqual([{ name: "send_tokens", args: SEND }]);
	});

	it("does not go out for anything that is written, only the button counts", async () => {
		script = [SEND, "Cancelled", SEND, "Cancelled again", "Hello"];

		await say("send 1 USDC to my friend");
		const first = await question(1);
		await say("yes, confirm");
		const second = await question(2);
		await say(second.confirm);
		await reply("Hello");

		await press(first.confirm);
		await press(second.confirm);
		expect(fibx.calls).toEqual([]);

		// The second message came while the first turn was still waiting. Its own
		// turn has to start from the history that the first one left behind.
		const [, , startOfSecondTurn] = model.doGenerateCalls;
		expect(JSON.stringify(startOfSecondTurn.prompt)).toContain("send 1 USDC to my friend");
	});

	it("is not forgotten when the model's provider fails after it", async () => {
		script = [SEND];
		const { doGenerate } = model;
		model.doGenerate = async (options) => {
			if (script.length > 0) return doGenerate(options);
			throw new Error("rate limit");
		};

		await say("send 1 USDC to my friend");
		await press((await question(1)).confirm);

		await vi.waitFor(() => expect(sent.at(-1)!.text).toContain("before you repeat it"));
		expect(JSON.stringify(store.get("42")!.history)).toContain("0xabc");
	});
});
