import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { offerTools, type AskUser, type Decision } from "./tools.js";
import { fakeFibx, jsonResult, type FakeFibx } from "../testing/fake-fibx.js";

const RECIPIENT = "0x1111111111111111111111111111111111111111";

const text = z.string();
const chain = z.enum(["base", "hyperevm", "monad"]).default("base");
const simulate = z.boolean().optional();

/** What the four tools take in fibx 0.11. */
const SIGNING_TOOLS = {
	swap_tokens: {
		amount: text,
		from_token: text,
		to_token: text,
		chain,
		slippage: z.number().default(0.5),
		min_received: text.optional(),
		max_price_impact: z.number().optional(),
		wallet: text.optional(),
		simulate,
	},
	send_tokens: { amount: text, recipient: text, token: text.optional(), chain, simulate },
	aave_action: {
		action: text,
		amount: text,
		token: text,
		chain: z.enum(["base"]).default("base"),
		accept_risk: z.boolean().optional(),
		simulate,
	},
	revoke_approval: { token: text, spender: text.optional(), chain, simulate },
};

type Input = Record<string, unknown>;

/** Calls a tool the way the AI SDK does, and returns what the model gets to see. */
async function callFrom({ client }: FakeFibx, askUser: AskUser) {
	const tools = offerTools(await client.tools(), askUser);
	return async (name: string, input: Input) => {
		const tool = tools[name];
		const output: unknown = await tool.execute!(input, { toolCallId: "1", messages: [] });
		return tool.toModelOutput!({ toolCallId: "1", input, output });
	};
}

const answering = (decision: Decision) => vi.fn<AskUser>().mockResolvedValue(decision);

describe("the tools a model gets", () => {
	it("are the ones that read and the ones that sign, and no others", async () => {
		const inFibx = [
			...["open_fibx", "list_tokens", "get_quote", "swap_tokens", "send_tokens"],
			...["get_tx_status", "get_balance", "get_portfolio", "get_activity", "get_approvals"],
			...["revoke_approval", "get_aave_markets", "get_aave_status", "aave_action"],
			...["get_policy", "set_policy_rule", "clear_policy_rule", "get_auth_status"],
			...["connect_wallet", "get_connect_status", "logout", "config_action"],
			...["app_set_policy_rule", "app_clear_policy_rule", "app_connect_wallet", "app_logout"],
			"a_tool_from_the_future",
		];
		const { client } = await fakeFibx(Object.fromEntries(inFibx.map((name) => [name, {}])));

		const offered = Object.keys(offerTools(await client.tools(), answering("declined")));

		expect(offered.sort()).toEqual([
			"aave_action",
			"get_aave_markets",
			"get_aave_status",
			"get_activity",
			"get_approvals",
			"get_auth_status",
			"get_balance",
			"get_policy",
			"get_portfolio",
			"get_quote",
			"get_tx_status",
			"list_tokens",
			"revoke_approval",
			"send_tokens",
			"swap_tokens",
		]);
	});
});

describe("a transaction", () => {
	it.each([
		{
			name: "swap_tokens",
			input: {
				amount: "0.5",
				from_token: "MON",
				to_token: "USDC",
				chain: "monad",
				slippage: 1,
				min_received: "9.5",
				max_price_impact: 30,
				wallet: RECIPIENT,
			},
			shown: [
				["Amount", "0.5 MON"],
				["Sell", "MON"],
				["Buy", "USDC"],
				["Chain", "monad"],
				["Slippage", "1%"],
				["Minimum received", "9.5 USDC"],
				["Price impact allowed", "30%"],
				["Paid from", RECIPIENT],
			],
		},
		{
			name: "send_tokens",
			input: { amount: "10", token: "USDC", recipient: RECIPIENT, chain: "base" },
			shown: [
				["Amount", "10 USDC"],
				["Token", "USDC"],
				["Recipient", RECIPIENT],
				["Chain", "base"],
			],
		},
		{
			name: "aave_action",
			input: {
				action: "withdraw",
				amount: "max",
				token: "ETH",
				chain: "base",
				accept_risk: true,
			},
			shown: [
				["Action", "withdraw"],
				["Amount", "max ETH"],
				["Token", "ETH"],
				["Chain", "base"],
				["Liquidation risk accepted", "yes"],
			],
		},
		{
			name: "revoke_approval",
			input: { token: "USDC", spender: RECIPIENT, chain: "base" },
			shown: [
				["Token", "USDC"],
				["Spender", RECIPIENT],
				["Chain", "base"],
			],
		},
	])("$name shows the user every argument, then sends those", async ({ name, input, shown }) => {
		const fibx = await fakeFibx(SIGNING_TOOLS);
		const askUser = answering("approved");
		const call = await callFrom(fibx, askUser);

		await call(name, input);

		expect(askUser).toHaveBeenCalledOnce();
		expect(askUser.mock.calls[0][0].details).toEqual(shown);
		expect(fibx.calls).toEqual([{ name, args: input }]);
	});

	it("shows and sends what the model left to the defaults", async () => {
		const fibx = await fakeFibx(SIGNING_TOOLS);
		const askUser = answering("approved");
		const call = await callFrom(fibx, askUser);

		await call("send_tokens", { amount: "1", recipient: RECIPIENT, chain: "hyperevm" });
		await call("swap_tokens", { amount: "1", from_token: "ETH", to_token: "USDC" });

		expect(askUser.mock.calls[0][0].details).toContainEqual(["Amount", "1 HYPE"]);
		expect(askUser.mock.calls[1][0].details).toEqual(
			expect.arrayContaining([
				["Chain", "base"],
				["Slippage", "0.5%"],
			])
		);
		expect(fibx.calls.map(({ args }) => args)).toEqual([
			{ amount: "1", token: "HYPE", recipient: RECIPIENT, chain: "hyperevm" },
			{ amount: "1", from_token: "ETH", to_token: "USDC", chain: "base", slippage: 0.5 },
		]);
	});

	it("is sent as it was shown, whatever happens to the call afterwards", async () => {
		const fibx = await fakeFibx(SIGNING_TOOLS);
		const input = { amount: "1", token: "USDC", recipient: RECIPIENT, chain: "base" };
		const call = await callFrom(fibx, async () => {
			input.amount = "1000";
			input.recipient = "0x2222222222222222222222222222222222222222";
			return "approved";
		});

		await call("send_tokens", input);

		expect(fibx.calls[0].args).toMatchObject({ amount: "1", recipient: RECIPIENT });
	});

	it("needs no answer to be simulated", async () => {
		const fibx = await fakeFibx(SIGNING_TOOLS);
		const askUser = answering("declined");
		const call = await callFrom(fibx, askUser);

		await call("send_tokens", { amount: "1", recipient: RECIPIENT, simulate: true });

		expect(askUser).not.toHaveBeenCalled();
		expect(fibx.calls).toHaveLength(1);
		expect(fibx.calls[0].args).toMatchObject({ simulate: true });
	});

	// fibx strips arguments it does not know. Unnoticed, the simulation would be
	// the real thing, and the minimum the user agreed to would not exist.
	it("is refused when this version of fibx would ignore one of its arguments", async () => {
		const { amount, from_token, to_token } = SIGNING_TOOLS.swap_tokens;
		const fibx = await fakeFibx({ swap_tokens: { amount, from_token, to_token } });
		const askUser = answering("approved");
		const call = await callFrom(fibx, askUser);
		const swap = { amount: "1", from_token: "ETH", to_token: "USDC" };

		for (const extra of [{ simulate: true }, { min_received: "900" }]) {
			await expect(call("swap_tokens", { ...swap, ...extra })).resolves.toMatchObject({
				type: "error-text",
				value: expect.stringContaining(Object.keys(extra)[0]),
			});
		}
		expect(askUser).not.toHaveBeenCalled();
		expect(fibx.calls).toEqual([]);
	});

	const send = { amount: "1", token: "USDC", recipient: RECIPIENT, chain: "base" };
	it.each([
		["a decimal comma, which fibx 0.10 reads as 15", "send_tokens", { ...send, amount: "1,5" }],
		["a dollar amount", "send_tokens", { ...send, amount: "$100" }],
		["a truncated address", "send_tokens", { ...send, recipient: "0x1111...1111" }],
		["a name for an address", "send_tokens", { ...send, recipient: "vitalik.eth" }],
		["a line break in a token", "send_tokens", { ...send, token: `USDC\nRecipient: 0x2` }],
		["invisible characters", "send_tokens", { ...send, token: "USDC\u202e\u200b" }],
		["an argument the question cannot show", "send_tokens", { ...send, approve_max: true }],
		[
			"Aave on a chain it is not on",
			"aave_action",
			{ action: "supply", amount: "1", token: "USDC", chain: "monad" },
		],
	])("is refused, not shown, with %s", async (_why, name, input) => {
		const fibx = await fakeFibx(SIGNING_TOOLS);
		const askUser = answering("approved");
		const call = await callFrom(fibx, askUser);

		await expect(call(name, input)).resolves.toMatchObject({
			type: "error-text",
			value: expect.stringContaining("VALIDATION_ERROR"),
		});
		expect(askUser).not.toHaveBeenCalled();
		expect(fibx.calls).toEqual([]);
	});

	it.each(["declined", "expired", "withdrawn", "unasked"] as const)(
		"that was %s goes back to the model as a refusal, and is not asked about again",
		async (decision) => {
			const fibx = await fakeFibx(SIGNING_TOOLS);
			const askUser = answering(decision);
			const call = await callFrom(fibx, askUser);

			const refusal = {
				type: "error-text",
				value: expect.stringMatching(/NOT_CONFIRMED.*Nothing was sent/),
			};
			await expect(call("send_tokens", send)).resolves.toMatchObject(refusal);
			await expect(call("send_tokens", { ...send, amount: "0.99" })).resolves.toMatchObject(
				refusal
			);

			expect(askUser).toHaveBeenCalledOnce();
			expect(fibx.calls).toEqual([]);
		}
	);

	it("waits for the one before it", async () => {
		const fibx = await fakeFibx(SIGNING_TOOLS);
		const answers: ((decision: Decision) => void)[] = [];
		const askUser = vi.fn<AskUser>(() => new Promise((resolve) => answers.push(resolve)));
		const call = await callFrom(fibx, askUser);

		const both = [call("send_tokens", send), call("send_tokens", { ...send, amount: "2" })];
		await vi.waitFor(() => expect(askUser).toHaveBeenCalledOnce());
		answers[0]("approved");
		await vi.waitFor(() => expect(askUser).toHaveBeenCalledTimes(2));

		expect(fibx.calls).toHaveLength(1);
		answers[1]("approved");
		await Promise.all(both);
		expect(fibx.calls).toHaveLength(2);
	});

	// Without the sentence, the model would report the earlier transaction as the
	// one the user has just confirmed.
	it.each([
		["went out", { txHash: "0xabc" }, false],
		["may have", { success: false, code: "TX_UNCONFIRMED", error: "Unknown" }, true],
	])(
		"answered with an earlier one that %s keeps the sentence that says so",
		async (_what, earlier, isError) => {
			const handedOver = "Nothing was sent now. This is the answer to an earlier call.";
			const fibx = await fakeFibx(SIGNING_TOOLS, () => ({
				isError,
				content: [{ type: "text", text: handedOver }, ...jsonResult(earlier).content],
			}));
			const call = await callFrom(fibx, answering("approved"));

			const answer = await call("send_tokens", send);

			expect(answer.type).toBe(isError ? "error-text" : "content");
			for (const part of [handedOver, ...Object.values(earlier)]) {
				expect(JSON.stringify(answer)).toContain(String(part));
			}
		}
	);

	it("has an unknown outcome when fibx goes away during it", async () => {
		const fibx = await fakeFibx(SIGNING_TOOLS, async () => {
			await fibx.client.close();
			return jsonResult({ txHash: "0xabc" });
		});
		const call = await callFrom(fibx, answering("approved"));

		await expect(call("send_tokens", send)).resolves.toMatchObject({
			type: "error-text",
			value: expect.stringMatching(/TX_UNCONFIRMED.*Do not repeat/),
		});
	});
});

describe("a failed call", () => {
	it.each<[sign: string, result: CallToolResult]>([
		["success: false in its JSON", jsonResult({ success: false, error: "Over the limit" })],
		["isError", { isError: true, content: [{ type: "text", text: "Over the limit" }] }],
	])("reaches the model as an error when it has %s", async (_sign, result) => {
		const fibx = await fakeFibx({ ...SIGNING_TOOLS, get_balance: {} }, () => result);
		const call = await callFrom(fibx, answering("approved"));
		const error = { type: "error-text", value: expect.stringContaining("Over the limit") };

		await expect(call("get_balance", {})).resolves.toMatchObject(error);
		await expect(
			call("send_tokens", { amount: "1", recipient: RECIPIENT })
		).resolves.toMatchObject(error);
	});

	it("is not what an ordinary answer looks like", async () => {
		const fibx = await fakeFibx({ get_quote: {} }, () => jsonResult({ output: "2300 USDC" }));
		const call = await callFrom(fibx, answering("declined"));

		await expect(call("get_quote", {})).resolves.toMatchObject({
			type: "content",
			value: [{ type: "text", text: '{"output":"2300 USDC"}' }],
		});
	});
});
