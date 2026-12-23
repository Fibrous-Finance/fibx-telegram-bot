import { Telegraf } from "telegraf";
import { message } from "telegraf/filters";
import { type BotContext } from "./middleware/session.js";
import { sessionMiddleware } from "./middleware/session.js";
import { rateLimitMiddleware } from "./middleware/rate-limit.js";
import { MessageQueue } from "./middleware/queue.js";
import { Confirmations } from "./confirmations.js";
import { type SessionStore } from "../session/store.js";
import { type McpProcessPool } from "../mcp/pool.js";
import { type Config } from "../lib/config.js";
import { startCommand } from "./commands/start.js";
import { createSetupHandlers } from "./commands/setup.js";
import { createAuthHandlers } from "./commands/auth.js";
import { helpCommand } from "./commands/help.js";
import { aboutCommand } from "./commands/about.js";
import { modelCommand } from "./commands/model.js";
import { createStatusCommand } from "./commands/status.js";
import { clearCommand } from "./commands/clear.js";
import { createDeleteKeyCommand } from "./commands/deletekey.js";
import { alertCommand } from "./commands/alert.js";
import { createMessageHandler } from "./handlers/message.js";
import { createCallbackHandler } from "./handlers/callback.js";
import { logger } from "../lib/logger.js";

export function createBot(
	config: Config,
	store: SessionStore,
	mcpPool: McpProcessPool
): Telegraf<BotContext> {
	const bot = new Telegraf<BotContext>(config.telegramBotToken);
	const queue = new MessageQueue();
	const confirmations = new Confirmations();

	const reportError = (err: unknown, ctx: BotContext) => {
		logger.error("Unhandled bot error", {
			error: err instanceof Error ? err.message : String(err),
			updateType: ctx.updateType,
		});
	};

	// ── Middleware ──
	bot.use(rateLimitMiddleware(config.rateLimitPerMinute));

	// A user's messages are handled one after another, and in the background.
	// Telegraf fetches no further updates until its handlers have returned, so a
	// turn that waits for a button would keep the press of it from arriving.
	bot.on("message", (ctx, next) => {
		confirmations.withdraw(ctx.from.id, ctx.chat.id);
		void queue.enqueue(ctx.from.id.toString(), () =>
			next().catch((err: unknown) => reportError(err, ctx))
		);
	});

	// After the queue, so a message finds the history the one before it left.
	bot.use(sessionMiddleware(store));

	// ── Commands ──
	const setupHandlers = createSetupHandlers(config);
	const authHandlers = createAuthHandlers(config, mcpPool);

	bot.command("start", startCommand);
	bot.command("setup", setupHandlers.setupCommand);
	bot.command("auth", authHandlers.authCommand);
	bot.command("help", helpCommand);
	bot.command("about", aboutCommand);
	bot.command("model", modelCommand);
	bot.command("status", createStatusCommand(mcpPool));
	bot.command("clear", clearCommand);
	bot.command("deletekey", createDeleteKeyCommand(mcpPool));
	bot.command("alert", alertCommand);

	// ── Callback queries (inline keyboard) ──
	const callbackHandler = createCallbackHandler(config, mcpPool, confirmations);
	bot.on("callback_query", callbackHandler);

	// ── Text messages ──
	const messageHandler = createMessageHandler(config, mcpPool, confirmations);

	bot.on(message("text"), async (ctx) => {
		const userId = ctx.from.id.toString();
		const text = ctx.message.text;

		// Check if this is part of a multi-step flow
		const authState = ctx.store.getAuthState(userId);

		if (authState?.step === "setup:api_key") {
			await ctx.sendChatAction("typing");
			await setupHandlers.handleApiKey(ctx, text);
			return;
		}

		if (authState?.step === "auth:email") {
			await ctx.sendChatAction("typing");
			await authHandlers.handleEmail(ctx, text);
			return;
		}

		if (authState?.step === "auth:otp") {
			await ctx.sendChatAction("typing");
			await authHandlers.handleOtp(ctx, text);
			return;
		}

		// Regular message → AI router
		await messageHandler(ctx);
	});

	// ── Error handler ──
	bot.catch(reportError);

	return bot;
}
