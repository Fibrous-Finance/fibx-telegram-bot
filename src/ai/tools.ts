import { asSchema, type InferToolOutput, type ToolExecutionOptions, type ToolSet } from "ai";
import type { MCPClient } from "@ai-sdk/mcp";
import { z } from "zod";
import {
	describeTransaction,
	isTransactionTool,
	parseTransaction,
	type TransactionRequest,
	type TransactionTool,
} from "./transactions.js";
import { logger } from "../lib/logger.js";

// @ai-sdk/mcp exports no names for what tools() returns.
type McpTools = Awaited<ReturnType<MCPClient["tools"]>>;
type McpTool = McpTools[string];
type McpResult = Extract<InferToolOutput<McpTool>, { content: unknown }>;

/** What became of a question. Only "approved" lets a transaction through. */
export type Decision = "approved" | "declined" | "expired" | "withdrawn" | "unasked";
export type AskUser = (request: TransactionRequest) => Promise<Decision>;

/** The tools that change nothing. The ones that sign are in transactions.ts. */
const READ_ONLY_TOOLS = [
	"get_auth_status",
	"get_quote",
	"list_tokens",
	"get_balance",
	"get_portfolio",
	"get_tx_status",
	"get_activity",
	"get_approvals",
	"get_aave_markets",
	"get_aave_status",
	"get_policy",
];

/**
 * The tools the model gets for one turn: the ones that only read, and the ones
 * that sign, each behind the user's own yes.
 *
 * Whatever else fibx has, now or in a later version, stays out. The session,
 * the RPC endpoints and the signing policy are not for a chat to change, and
 * open_fibx draws an app that Telegram cannot show.
 */
export function offerTools(available: McpTools, askUser: AskUser): ToolSet {
	const confirmFirst = createGate(askUser);
	const offered: ToolSet = {};
	for (const [name, tool] of Object.entries(available)) {
		if (READ_ONLY_TOOLS.includes(name)) offered[name] = markFailures(tool);
		else if (isTransactionTool(name)) offered[name] = markFailures(confirmFirst(name, tool));
	}
	return offered;
}

const REFUSED: Record<Exclude<Decision, "approved">, string> = {
	declined: "The user pressed Cancel.",
	expired: "The user did not answer in time.",
	withdrawn: "The user sent another message instead of confirming.",
	unasked: "The question could not be shown to the user.",
};

/**
 * Holds a transaction back until the user has agreed to its exact arguments.
 *
 * One gate serves one turn. It asks one question at a time, and none after a
 * no: a model, or a text that talked it into something, cannot go on asking
 * until the user gives in.
 */
function createGate(askUser: AskUser) {
	let refusal: McpResult | null = null;
	let previous: Promise<unknown> = Promise.resolve();

	async function run(
		name: TransactionTool,
		tool: McpTool,
		input: unknown,
		options: ToolExecutionOptions | undefined
	): Promise<McpResult> {
		// A copy, so nothing that still holds `input` can change what was agreed to.
		const args = parseTransaction(name, input);
		if (typeof args === "string") return failure("VALIDATION_ERROR", args);
		// The type allows for a stream of results. An MCP tool has one.
		const send = async () => (await tool.execute(args, options)) as McpResult;

		// fibx drops an argument it does not know without a word. The user would
		// agree to a minimum that nobody enforces, or a simulation would be real.
		const { properties = {} } = await asSchema(tool.inputSchema).jsonSchema;
		const unknown = Object.keys(input as object).filter((key) => !(key in properties));
		if (unknown.length > 0) {
			return failure(
				"VALIDATION_ERROR",
				`This version of fibx has no ${unknown.join(", ")} for ${name}. Call it without.`
			);
		}

		if (args.simulate) return send();
		if (refusal) return refusal;

		const decision = await askUser(describeTransaction(name, args));
		if (decision !== "approved") {
			refusal = failure(
				"NOT_CONFIRMED",
				`${REFUSED[decision]} Nothing was sent. Do not call this again unless the user asks for it.`
			);
			return refusal;
		}

		try {
			return await send();
		} catch (error) {
			// fibx reports its own failures as results. This is the process gone,
			// perhaps after it sent the transaction.
			logger.error("fibx broke off during a transaction", {
				toolName: name,
				error: error instanceof Error ? error.message : String(error),
			});
			return failure(
				"TX_UNCONFIRMED",
				"The connection to fibx broke off, so it is unknown whether the transaction was sent. Do not repeat the call."
			);
		}
	}

	return (name: TransactionTool, tool: McpTool): McpTool => ({
		...tool,
		execute: (input, options) => {
			const result = previous.then(() => run(name, tool, input, options));
			previous = result.catch(() => undefined);
			return result;
		},
	});
}

function failure(code: string, error: string): McpResult {
	const text = JSON.stringify({ success: false, code, error });
	return { isError: true, content: [{ type: "text", text }] };
}

/** Gives the model a failed call as an error rather than as one more answer. */
function markFailures(tool: McpTool): McpTool {
	return {
		...tool,
		toModelOutput: (call) => {
			const error = failureText(call.output);
			if (error !== null) return { type: "error-text", value: error };
			return tool.toModelOutput!(call);
		},
	};
}

const failedAnswer = z.object({ success: z.literal(false) });

/**
 * What a failed call says, or null for one that worked. fibx 0.11 sets isError;
 * 0.10 answers like a success whose JSON says `success: false`.
 */
export function failureText(output: unknown): string | null {
	// The MCP client has checked its shape, or failure() above made it.
	const { isError, content } = output as McpResult;
	const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	return isError || saysFailure(text) ? text : null;
}

function saysFailure(text: string): boolean {
	try {
		return failedAnswer.safeParse(JSON.parse(text)).success;
	} catch {
		return false; // not JSON
	}
}
