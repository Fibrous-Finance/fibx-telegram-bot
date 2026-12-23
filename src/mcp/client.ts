import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "../lib/logger.js";

/**
 * What a child gets of the bot's environment, besides FIBX_*: what npx needs to
 * find node, reach the registry and run. The list is of what passes, because
 * nobody can list what must not: the bot token, the encryption secret, an LLM
 * key, whatever else the host has.
 */
const INHERITED = [
	"PATH",
	"TMPDIR",
	"TEMP",
	"TMP",
	// Where the registry is behind a proxy, a mirror or a private CA
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"NODE_USE_ENV_PROXY",
	"NODE_EXTRA_CA_CERTS",
	"NPM_CONFIG_REGISTRY",
	// Windows
	"SYSTEMROOT",
	"SYSTEMDRIVE",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"PROGRAMFILES",
	"PROCESSOR_ARCHITECTURE",
];

function childEnvironment(userHome: string, serverUrl: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		// Both cases are in use: Path on Windows, https_proxy everywhere.
		const passes = INHERITED.includes(name.toUpperCase()) || name.startsWith("FIBX_");
		if (passes && value !== undefined) env[name] = value;
	}

	// Every variable that decides where fibx, npm or node look for a user's
	// files, on every platform: one left out is the operator's own.
	return {
		...env,
		HOME: userHome,
		XDG_CONFIG_HOME: join(userHome, ".config"),
		XDG_DATA_HOME: join(userHome, ".local", "share"),
		XDG_STATE_HOME: join(userHome, ".local", "state"),
		XDG_CACHE_HOME: join(userHome, ".cache"),
		USERPROFILE: userHome,
		HOMEDRIVE: userHome.slice(0, 2),
		HOMEPATH: userHome.slice(2),
		APPDATA: join(userHome, "AppData", "Roaming"),
		LOCALAPPDATA: join(userHome, "AppData", "Local"),
		// Signing has to reach the server that issued the session.
		FIBX_API_URL: serverUrl,
	};
}

/**
 * Create an MCP client connected to the fibx CLI via stdio transport.
 *
 * Each user gets a distinct virtual HOME, so the application routes session
 * files, config, and caches to separate directories, and an environment
 * without the bot's secrets. These child processes still run under the bot's
 * OS account; this is not an OS user or container security boundary.
 */
export async function createFibxMcpClient(
	command: string,
	args: string[],
	userHome: string,
	serverUrl: string
): Promise<MCPClient> {
	const env = childEnvironment(userHome, serverUrl);

	// npx on Windows fails when its global folder is missing, which in a new
	// APPDATA it is.
	if (process.platform === "win32") {
		await mkdir(join(env.APPDATA, "npm"), { recursive: true });
	}

	// Not the transport in @ai-sdk/mcp/mcp-stdio: its close() only sends SIGTERM,
	// on which fibx stops at once, even between signing a transaction and sending
	// it. This one ends fibx's input, lets it finish the step it is in, and kills
	// it only if it is still there after that.
	const transport = new StdioClientTransport({ command, args, env });

	const client = await createMCPClient({ transport });

	logger.debug("MCP client created", { command, args, userHome });

	return client;
}
