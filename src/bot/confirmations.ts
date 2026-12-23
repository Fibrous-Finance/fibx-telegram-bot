import { randomBytes } from "node:crypto";
import { Markup } from "telegraf";
import type { BotContext } from "./middleware/session.js";
import type { Decision } from "../ai/tools.js";
import type { TransactionRequest } from "../ai/transactions.js";
import { escapeHtml } from "../lib/format.js";
import { logger } from "../lib/logger.js";

/** What every button of a confirmation starts its callback data with. */
export const CONFIRM_PREFIX = "confirm:";

const TTL_MINUTES = 3;

type Answer = Exclude<Decision, "unasked">;

const OUTCOME: Record<Answer, string> = {
	approved: "Confirmed",
	declined: "Cancelled",
	expired: "Expired, nothing was sent",
	withdrawn: "Cancelled by your next message",
};

interface Question {
	userId: number;
	chatId: number;
	expiresAt: number;
	settle: (answer: Answer) => void;
}

/**
 * The questions users have open about transactions.
 *
 * The buttons are the only way to a yes. Each carries a random id that is good
 * for one press, by the user who was asked, in the chat it was asked in. What a
 * message says is never read as an answer. Questions live in memory, so none
 * outlives a restart of the bot.
 */
export class Confirmations {
	private readonly questions = new Map<string, Question>();

	/** Shows the user a transaction and waits for the press of a button. */
	async ask(ctx: BotContext, request: TransactionRequest): Promise<Decision> {
		const id = randomBytes(16).toString("base64url");
		const ttlMs = TTL_MINUTES * 60_000;
		// Open before the message is out: a quick press can overtake the reply
		// from Telegram that says it was sent.
		const answered = new Promise<Answer>((settle) => {
			this.questions.set(id, {
				userId: ctx.from!.id,
				chatId: ctx.chat!.id,
				expiresAt: Date.now() + ttlMs,
				settle,
			});
		});
		const timer = setTimeout(() => this.settle(id, "expired"), ttlMs);
		const text = render(request);

		try {
			const message = await ctx.reply(
				`${text}\n\nNothing is signed until you press Confirm. ` +
					`The buttons work for ${TTL_MINUTES} minutes, and any message you send cancels this.`,
				{
					parse_mode: "HTML",
					...Markup.inlineKeyboard([
						Markup.button.callback("Confirm", `${CONFIRM_PREFIX}${id}:yes`),
						Markup.button.callback("Cancel", `${CONFIRM_PREFIX}${id}:no`),
					]),
				}
			);
			const answer = await answered;
			// Not awaited: the transaction does not wait for the chat to be tidy.
			void closeMessage(ctx, message.message_id, `${text}\n\n<b>${OUTCOME[answer]}</b>`);
			return answer;
		} catch (error) {
			this.questions.delete(id);
			logger.error("Could not ask for a confirmation", { error: String(error) });
			return "unasked";
		} finally {
			clearTimeout(timer);
		}
	}

	/** Handles the press of a button that ask() made. */
	async press(ctx: BotContext, data: string): Promise<void> {
		const [id, answer] = data.slice(CONFIRM_PREFIX.length).split(":");
		const question = this.questions.get(id);

		// By the clock too: the timer stands still while the machine sleeps.
		if (!question || Date.now() >= question.expiresAt) {
			this.settle(id, "expired");
			await ctx.answerCbQuery("This is no longer open. Your press did nothing.", {
				show_alert: true,
			});
			return;
		}
		if (question.userId !== ctx.from?.id || question.chatId !== ctx.chat?.id) {
			await ctx.answerCbQuery("Only the person who was asked can answer this.", {
				show_alert: true,
			});
			return;
		}

		this.settle(id, answer === "yes" ? "approved" : "declined");
		await ctx.answerCbQuery();
	}

	/** Cancels what a user has open in a chat: whoever writes instead of pressing has moved on. */
	withdraw(userId: number, chatId: number): void {
		for (const [id, question] of this.questions) {
			if (question.userId === userId && question.chatId === chatId) {
				this.settle(id, "withdrawn");
			}
		}
	}

	private settle(id: string, answer: Answer): void {
		const question = this.questions.get(id);
		this.questions.delete(id);
		question?.settle(answer);
	}
}

/** Every value goes in as code, where Telegram makes no links or mentions of it. */
function render({ title, details }: TransactionRequest): string {
	const lines = details.map(
		([label, value]) => `${escapeHtml(label)}: <code>${escapeHtml(value)}</code>`
	);
	return [`<b>${escapeHtml(title)}</b>`, "", ...lines].join("\n");
}

/** Takes the buttons away and leaves what was asked, with what became of it. */
async function closeMessage(ctx: BotContext, messageId: number, text: string): Promise<void> {
	try {
		await ctx.telegram.editMessageText(ctx.chat!.id, messageId, undefined, text, {
			parse_mode: "HTML",
		});
	} catch (error) {
		logger.warn("Could not close a confirmation message", { error: String(error) });
	}
}
