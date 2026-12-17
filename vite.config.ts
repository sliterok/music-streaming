import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const vdsTarget = process.env.VDS_DEV_TARGET || "http://localhost:3000";

/**
 * Builds the Preact web UI (src/client) into ./public, which the VDS serves.
 * `pnpm dev:web` serves it on :5173 and proxies the API, auth and signaling
 * WebSocket to a VDS running on :3000.
 */
export default defineConfig({
	root: path.resolve(rootDir, "src/client"),
	publicDir: path.resolve(rootDir, "src/client/public"),
	oxc: {
		jsx: { runtime: "automatic", importSource: "preact" },
	},
	build: {
		outDir: path.resolve(rootDir, "public"),
		emptyOutDir: true,
		target: "es2022",
		sourcemap: true,
		rolldownOptions: {
			input: {
				main: path.resolve(rootDir, "src/client/index.html"),
				// Streams remote (WebRTC) tracks to <audio>; must sit at the site root to control every page.
				"remote-stream-sw": path.resolve(rootDir, "src/client/remote-stream-sw.ts"),
			},
			output: {
				entryFileNames: (chunk) => (chunk.name === "remote-stream-sw" ? "remote-stream-sw.js" : "assets/[name]-[hash].js"),
			},
		},
	},
	server: {
		port: 5173,
		proxy: {
			"/api": { target: vdsTarget, changeOrigin: true, ws: true },
			"/auth": { target: vdsTarget, changeOrigin: true },
		},
	},
});
