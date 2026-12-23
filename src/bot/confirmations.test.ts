import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotContext } from "./middleware/session.js";
import { Confirmations } from "./confirmations.js";

const REQUEST = {
	title: "Confirm this transfer",
	details: [["Recipient", "0x1111111111111111111111111111111111111111"]] as [string, string][],
};

/** One user in one chat, with what the bot told them. */
function person(userId = 42, chatId = 42) {
	const reply = vi.fn().mockResolvedValue({ message_id: 7 });
	const editMessageText = vi.fn().mockResolvedValue(true);
	const answerCbQuery = vi.fn().mockResolvedValue(true);
	const ctx = {
		from: { id: userId },
		chat: { id: chatId },
		reply,
		telegram: { editMessageText },
		answerCbQuery,
	} as unknown as BotContext;
	return { ctx, reply, editMessageText, answerCbQuery };
}

type Person = ReturnType<typeof person>;

/** The callback data of the buttons under the last question. */
function buttons({ reply }: Person): { confirm: string; cancel: string } {
	const [[confirm, cancel]] = reply.mock.lastCall![1].reply_markup.inline_keyboard;
	return { confirm: confirm.callback_data, cancel: cancel.callback_data };
}

describe("Confirmations", () => {
	let confirmations: Confirmations;
	let user: Person;
	/** What ask() has resolved to, or undefined while it waits. */
	let decision: string | undefined;

	async function ask() {
		decision = undefined;
		void confirmations.ask(user.ctx, REQUEST).then((result) => (decision = result));
		await vi.advanceTimersByTimeAsync(0);
	}

	async function press(who: Person, data: string) {
		await confirmations.press(who.ctx, data);
		await vi.advanceTimersByTimeAsync(0);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		confirmations = new Confirmations();
		user = person();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("resolves with the button the user pressed", async () => {
		await ask();
		expect(decision).toBeUndefined();
		await press(user, buttons(user).confirm);
		expect(decision).toBe("approved");

		await ask();
		await press(user, buttons(user).cancel);
		expect(decision).toBe("declined");
	});

	it("takes no answer from another user, or from another chat", async () => {
		await ask();
		const { confirm } = buttons(user);

		await press(person(43, 42), confirm);
		await press(person(42, -100), confirm);
		expect(decision).toBeUndefined();

		// And the attempts have not used the button up.
		await press(user, confirm);
		expect(decision).toBe("approved");
	});

	it("takes one press per question", async () => {
		await ask();
		const first = buttons(user).confirm;
		await press(user, first);

		await ask();
		await press(user, first);
		expect(decision).toBeUndefined();
		expect(user.answerCbQuery).toHaveBeenLastCalledWith(expect.any(String), {
			show_alert: true,
		});
	});

	it("expires, and takes no press after that", async () => {
		await ask();
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(decision).toBeUndefined();
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(decision).toBe("expired");

		await press(user, buttons(user).confirm);
		expect(decision).toBe("expired");
	});

	it("counts the time the machine was asleep, when timers stand still", async () => {
		await ask();
		vi.setSystemTime(Date.now() + 60 * 60_000);
		await press(user, buttons(user).confirm);
		expect(decision).toBe("expired");
	});

	it("is cancelled when the same user writes in the same chat", async () => {
		await ask();
		confirmations.withdraw(43, 42);
		confirmations.withdraw(42, -100);
		await vi.advanceTimersByTimeAsync(0);
		expect(decision).toBeUndefined();

		confirmations.withdraw(42, 42);
		await vi.advanceTimersByTimeAsync(0);
		expect(decision).toBe("withdrawn");
	});

	it("is a no when the question cannot be sent", async () => {
		user.reply.mockRejectedValueOnce(new Error("Telegram is down"));
		await ask();
		expect(decision).toBe("unasked");
	});

	it("shows markup in a value as text, then what became of the question", async () => {
		const details: [string, string][] = [["Token", "<b>USDC</b>&<a href='x'>"]];
		void confirmations.ask(user.ctx, { title: "Confirm", details });
		await vi.advanceTimersByTimeAsync(0);

		const [question, options] = user.reply.mock.lastCall!;
		expect(options.parse_mode).toBe("HTML");
		expect(question).toContain(
			"Token: <code>&lt;b&gt;USDC&lt;/b&gt;&amp;&lt;a href='x'&gt;</code>"
		);

		await press(user, buttons(user).cancel);
		const [chatId, messageId, , closed, closedOptions] = user.editMessageText.mock.lastCall!;
		expect([chatId, messageId]).toEqual([42, 7]);
		expect(closed).toContain("&lt;b&gt;USDC");
		expect(closed).toContain("Cancelled");
		expect(closedOptions).not.toHaveProperty("reply_markup");
	});
});
