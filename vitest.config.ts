import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: { obsidian: "/test/obsidian.ts" },
		// An ignored production main.js may already exist beside main.ts.
		extensions: [".ts", ".mts", ".js", ".mjs", ".json"],
	},
	test: {
		environment: "node",
	},
});
