import { defineConfig } from "tsup";

export default defineConfig({
	entry: ["src/index.ts"],
	format: ["esm"],
	target: "node20",
	outDir: "dist",
	clean: true,
	sourcemap: true,
	dts: false,
	splitting: false,
	external: [
		"telegraf",
		"ai",
		"@ai-sdk/mcp",
		"@ai-sdk/openai",
		"@ai-sdk/anthropic",
		"@ai-sdk/google",
		"@modelcontextprotocol/client",
		"better-sqlite3",
		"zod",
		"env-paths",
	],
});
