import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFibxMcpClient } from "./client.js";
import { writeSessionFile } from "../auth/fibx-auth.js";

/**
 * Stands in for fibx on the platform it is given: it finds its config with
 * env-paths, as fibx does, and answers the MCP handshake with what it found. At
 * the end of its input it has something to finish, as fibx may.
 */
const CHILD = `
	import { createInterface } from "node:readline";
	import { readFile, writeFile } from "node:fs/promises";
	import { join } from "node:path";
	import envPaths from "env-paths";
	Object.defineProperty(process, "platform", { value: process.argv[1] });
	const { config } = envPaths("fibx");
	const session = await readFile(join(config, "session.json"), "utf8").catch(() => null);
	const report = JSON.stringify({ env: process.env, config, session });
	createInterface({ input: process.stdin }).on("line", (line) => {
		const { id, method, params } = JSON.parse(line);
		if (method !== "initialize") return;
		const { protocolVersion } = params;
		const serverInfo = { name: "child", version: report };
		console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion, capabilities: {}, serverInfo } }));
	}).on("close", () => writeFile(join(process.env.HOME, "finished"), ""));
`;

interface Report {
	env: Record<string, string>;
	config: string;
	session: string | null;
}

const SERVER = "https://fibx-server.example";

async function startChild(platform: string, userHome: string): Promise<Report> {
	const args = ["--input-type=module", "--eval", CHILD, platform];
	const client = await createFibxMcpClient(process.execPath, args, userHome, SERVER);
	await client.close();
	return JSON.parse(client.serverInfo.version) as Report;
}

describe("the fibx process of a user", () => {
	let userHome: string;

	beforeEach(async () => {
		userHome = await mkdtemp(join(tmpdir(), "fibx-user-home-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(userHome, { recursive: true, force: true });
	});

	it.each([
		["linux", [".config", "fibx-nodejs"]],
		["darwin", ["Library", "Preferences", "fibx-nodejs"]],
		["win32", ["AppData", "Roaming", "fibx-nodejs", "Config"]],
	])(
		"on %s finds the session the bot wrote for them, not the operator's",
		async (platform, path) => {
			for (const name of [
				"HOME",
				"USERPROFILE",
				"XDG_CONFIG_HOME",
				"APPDATA",
				"LOCALAPPDATA",
			]) {
				vi.stubEnv(name, join(tmpdir(), "operator"));
			}
			vi.spyOn(process, "platform", "get").mockReturnValue(platform as NodeJS.Platform);

			await writeSessionFile(userHome, {
				userId: "user",
				walletId: "wallet",
				walletAddress: "0x1111111111111111111111111111111111111111",
				token: "jwt",
			});
			const child = await startChild(platform, userHome);

			expect(child.config).toBe(join(userHome, ...path));
			expect(JSON.parse(child.session ?? "null")).toMatchObject({
				type: "privy",
				walletAddress: "0x1111111111111111111111111111111111111111",
				userJwt: "jwt",
			});
			expect(Object.values(child.env).join()).not.toContain("operator");
		}
	);

	// The npx of Node 20 and 22 stops with ENOENT when it is missing.
	it("finds npm's global folder in place on Windows", async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("win32");

		const { env } = await startChild("win32", userHome);

		expect(existsSync(join(env.APPDATA, "npm"))).toBe(true);
	});

	it("gets what npx and fibx need, and none of the bot's secrets", async () => {
		const secrets = {
			TELEGRAM_BOT_TOKEN: "secret-1",
			BOT_ENCRYPTION_SECRET: "secret-2",
			OPENAI_API_KEY: "secret-3",
			ANTHROPIC_API_KEY: "secret-4",
			GOOGLE_GENERATIVE_AI_API_KEY: "secret-5",
			SOME_OTHER_CREDENTIAL: "secret-6",
		};
		const needed = {
			https_proxy: "http://proxy.example",
			FIBX_WC_PROJECT_ID: "project",
		};
		for (const [name, value] of Object.entries({ ...secrets, ...needed })) {
			vi.stubEnv(name, value);
		}

		const { env } = await startChild(process.platform, userHome);

		expect(Object.values(env).join()).not.toContain("secret-");
		expect(env).toMatchObject({ ...needed, PATH: process.env.PATH });
	});

	// Killed instead, it could stop between signing a transaction and sending it.
	it("finishes what it is doing before its session is closed", async () => {
		await startChild(process.platform, userHome);

		expect(existsSync(join(userHome, "finished"))).toBe(true);
	});

	it("signs with the server the bot logs in to", async () => {
		vi.stubEnv("FIBX_API_URL", "https://another-server.example");

		const { env } = await startChild(process.platform, userHome);

		expect(env.FIBX_API_URL).toBe(SERVER);
	});
});
