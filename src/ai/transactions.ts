import { z } from "zod";
import { SUPPORTED_CHAINS, type ChainName } from "../alerts/price-feed.js";
import { PLAIN_DECIMAL } from "../lib/format.js";

/** What the user is asked before a transaction, for the chat to show as it is. */
export interface TransactionRequest {
	title: string;
	details: [label: string, value: string][];
}

const NATIVE_COIN: Record<ChainName, string> = { base: "ETH", hyperevm: "HYPE", monad: "MON" };

// fibx 0.10 reads "1,5" as 15. The user would approve one and pay the other.
const amount = z
	.string()
	.max(100)
	.regex(PLAIN_DECIMAL, "must be a plain decimal like 1.5, with no commas and no $");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a full 0x address");
// No line breaks, spaces or invisible characters, which could dress up the question.
const token = z
	.string()
	.max(100)
	.regex(/^[^\p{C}\p{Z}]+$/u, "must be a token symbol or address");
const chain = z.enum(SUPPORTED_CHAINS).default("base");
const simulate = z.boolean().optional();

/**
 * The tools that sign, with every argument a user can be asked to approve.
 *
 * Strict, so a call with an argument that is not here is refused: the question
 * could not show it. The defaults are filled in rather than left to fibx, so
 * that what the user reads is all of what is sent.
 */
const TRANSACTIONS = {
	swap_tokens: {
		title: "Confirm this swap",
		args: z.strictObject({
			amount,
			from_token: token,
			to_token: token,
			chain,
			slippage: z.number().default(0.5),
			min_received: amount.optional(),
			max_price_impact: z.number().optional(),
			wallet: address.optional(),
			simulate,
		}),
	},
	send_tokens: {
		title: "Confirm this transfer",
		args: z
			.strictObject({ amount, token: token.optional(), recipient: address, chain, simulate })
			.transform(({ amount, token, ...rest }) => ({
				amount,
				token: token ?? NATIVE_COIN[rest.chain],
				...rest,
			})),
	},
	aave_action: {
		title: "Confirm this Aave transaction",
		args: z.strictObject({
			action: z.enum(["supply", "borrow", "repay", "withdraw"]),
			amount: z
				.string()
				.max(100)
				.refine(
					(value) => value === "max" || PLAIN_DECIMAL.test(value),
					'must be a plain decimal like 1.5, or "max"'
				),
			token,
			chain: z.literal("base").default("base"),
			accept_risk: z.boolean().optional(),
			simulate,
		}),
	},
	revoke_approval: {
		title: "Confirm revoking this approval",
		args: z.strictObject({ token, spender: address.optional(), chain, simulate }),
	},
};

export type TransactionTool = keyof typeof TRANSACTIONS;
export type TransactionArgs = z.output<(typeof TRANSACTIONS)[TransactionTool]["args"]>;

type KeysOf<T> = T extends unknown ? keyof T : never;

/** Complete by type: an argument without a label does not compile. */
const LABELS: Record<Exclude<KeysOf<TransactionArgs>, "simulate">, string> = {
	action: "Action",
	amount: "Amount",
	token: "Token",
	from_token: "Sell",
	to_token: "Buy",
	recipient: "Recipient",
	spender: "Spender",
	chain: "Chain",
	slippage: "Slippage",
	min_received: "Minimum received",
	max_price_impact: "Price impact allowed",
	wallet: "Paid from",
	accept_risk: "Liquidation risk accepted",
};

export function isTransactionTool(name: string): name is TransactionTool {
	return Object.hasOwn(TRANSACTIONS, name);
}

/** The arguments of a call as they will be sent, or what is wrong with them. */
export function parseTransaction(tool: TransactionTool, input: unknown): TransactionArgs | string {
	const result = TRANSACTIONS[tool].args.safeParse(input);
	if (result.success) return result.data;
	return result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

export function describeTransaction(
	tool: TransactionTool,
	args: TransactionArgs
): TransactionRequest {
	const { simulate: _simulate, ...shown } = args;
	const details = Object.entries(shown).map(([name, value]): [string, string] => [
		LABELS[name as keyof typeof LABELS],
		describeValue(name, value, args),
	]);
	if (tool === "revoke_approval" && !("spender" in args)) {
		details.push([LABELS.spender, "every contract fibx approves itself"]);
	}
	return { title: TRANSACTIONS[tool].title, details };
}

function describeValue(
	name: string,
	value: string | number | boolean,
	args: TransactionArgs
): string {
	if (typeof value === "boolean") return value ? "yes" : "no";
	// Amounts are text. What comes as a number is a percentage.
	if (typeof value === "number") return `${value}%`;
	if (name === "amount") return `${value} ${"from_token" in args ? args.from_token : args.token}`;
	if (name === "min_received" && "to_token" in args) return `${value} ${args.to_token}`;
	return value;
}
