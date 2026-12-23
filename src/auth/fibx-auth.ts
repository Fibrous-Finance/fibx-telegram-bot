import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "../lib/logger.js";

export interface FibxAuthResult {
	userId: string;
	walletId: string;
	walletAddress: string;
	token: string;
}

/** Request an OTP email via fibx-server */
export async function requestLogin(serverUrl: string, email: string): Promise<void> {
	const res = await fetch(`${serverUrl}/auth/login`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email }),
	});

	if (!res.ok) {
		const text = await res.text().catch(() => "Unknown error");
		logger.error("fibx login request failed", { status: res.status, body: text });
		throw new Error("Login request failed. Please try again.");
	}
}

/** Verify OTP and receive wallet + JWT */
export async function verifyOtp(
	serverUrl: string,
	email: string,
	code: string
): Promise<FibxAuthResult> {
	const res = await fetch(`${serverUrl}/auth/verify`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email, code }),
	});

	if (!res.ok) {
		const text = await res.text().catch(() => "Unknown error");
		logger.error("fibx OTP verification failed", { status: res.status, body: text });
		throw new Error("Verification failed. Please check your code and try again.");
	}

	return (await res.json()) as FibxAuthResult;
}

/**
 * Resolve the fibx CLI config directory for a given user HOME.
 *
 * Mirrors what `env-paths('fibx').config` returns on each platform:
 * - macOS: userHome/Library/Preferences/fibx-nodejs
 * - Windows: userHome/AppData/Roaming/fibx-nodejs/Config  (via APPDATA)
 * - Linux:  userHome/.config/fibx-nodejs  (via XDG_CONFIG_HOME)
 *
 * The MCP client points those variables here. "-nodejs" is env-paths' own
 * suffix, on every platform.
 */
function getFibxConfigDir(userHome: string): string {
	if (process.platform === "darwin") {
		return join(userHome, "Library", "Preferences", "fibx-nodejs");
	}
	if (process.platform === "win32") {
		return join(userHome, "AppData", "Roaming", "fibx-nodejs", "Config");
	}
	return join(userHome, ".config", "fibx-nodejs");
}

/**
 * Write a session file that the fibx CLI MCP process can read.
 *
 * The fibx CLI uses `env-paths('fibx').config` which resolves to
 * a platform-specific path. For application-level separation, each user's
 * MCP child receives a distinct virtual HOME/config path, so we mirror
 * env-paths behavior there. All children still share the bot's OS account.
 */
export async function writeSessionFile(userHome: string, auth: FibxAuthResult): Promise<void> {
	const configDir = getFibxConfigDir(userHome);
	await mkdir(configDir, { recursive: true, mode: 0o700 });

	const session = {
		type: "privy" as const,
		userId: auth.userId,
		walletId: auth.walletId,
		walletAddress: auth.walletAddress,
		userJwt: auth.token,
		createdAt: new Date().toISOString(),
	};

	// The file holds a bearer JWT for the user's wallet and has to stay readable
	// by the CLI subprocess, so it cannot be encrypted the way API keys are.
	// Restrict it to the owning OS account instead of leaving it world-readable.
	// Other bot children run under that same account, so correct per-user path
	// selection remains part of the application trust boundary.
	const sessionPath = join(configDir, "session.json");
	await writeFile(sessionPath, JSON.stringify(session, null, 2), {
		encoding: "utf-8",
		mode: 0o600,
	});
	// `mode` above only applies when the file is created; on re-auth the file
	// already exists and keeps its old permissions, so set them explicitly.
	await chmod(sessionPath, 0o600);
	logger.info("fibx session file written", {
		userHome,
		address: auth.walletAddress,
	});
}
