import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

export interface FakeFibx {
	client: MCPClient;
	/** What reached fibx: for a tool that signs, what would have been signed. */
	calls: { name: string; args: unknown }[];
}

/** An MCP server that stands in for fibx, without a process, a network or a wallet. */
export async function fakeFibx(
	tools: Record<string, z.ZodRawShape>,
	answer: (name: string) => CallToolResult | Promise<CallToolResult> = () =>
		jsonResult({ txHash: "0xabc" })
): Promise<FakeFibx> {
	const calls: FakeFibx["calls"] = [];
	const server = new McpServer({ name: "fibx", version: "0.0.0" });
	for (const [name, inputSchema] of Object.entries(tools)) {
		server.registerTool(name, { inputSchema }, (args: unknown) => {
			calls.push({ name, args });
			return answer(name);
		});
	}

	const [ours, theirs] = InMemoryTransport.createLinkedPair();
	await server.connect(theirs);
	return { client: await createMCPClient({ transport: ours }), calls };
}

export function jsonResult(data: object): CallToolResult {
	return { content: [{ type: "text", text: JSON.stringify(data) }] };
}
