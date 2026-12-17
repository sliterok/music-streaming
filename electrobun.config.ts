import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ElectrobunConfig } from "electrobun";
import pkg from "./package.json";

function readDotEnvVdsUrl(): string | undefined {
	const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".env");
	if (!fs.existsSync(envPath)) return undefined;
	const found: Record<string, string> = {};
	try {
		for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq <= 0) continue;
			const key = trimmed.slice(0, eq).trim();
			if (key !== "VDS_URL" && key !== "APP_URL") continue;
			const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
			if (value) found[key] = value;
		}
	} catch {}
	return found.VDS_URL || found.APP_URL;
}

const buildVdsUrl = (process.env.VDS_URL || process.env.APP_URL || readDotEnvVdsUrl() || "http://localhost:3000")
	.trim()
	.replace(/\/+$/, "");

export default {
	app: {
		name: "Torrent Radio",
		identifier: "io.github.sliterok.torrentradio",
		version: pkg.version || "1.0.0",
		description: "Zero-server P2P BitTorrent music radio desktop client",
	},
	build: {
		mainProcess: "bun",
		bun: {
			entrypoint: "src/bun/index.ts",
			alias: {
				"node-gyp-build": "./src/bun/shims/node-gyp-build.ts",
				"node-datachannel": "./src/bun/shims/node-datachannel.ts",
			},
		},
		copy: {
			"assets/icon-32.png": "views/assets/tray-icon.png",
			"assets/icon.ico": "views/assets/tray-icon.ico",
		},
		mac: {
			bundleMode: "expanded",
			bundleCEF: false,
			codesign: false,
			notarize: false,
			createDmg: true,
			icons: "assets/icon.iconset",
		},
		linux: {
			bundleCEF: false,
			icon: "assets/icon.png",
		},
		win: {
			bundleCEF: false,
			codesign: false,
			icon: "assets/icon.ico",
		},
	},
	scripts: {
		preBuild: "./scripts/preBuild.ts",
		postWrap: "./scripts/postWrap.ts",
	},
	runtime: {
		// The app lives in the tray when its window is closed; "Quit" in the tray menu exits.
		exitOnLastWindowClosed: false,
		rpcTransport: "native",
		vdsUrl: buildVdsUrl,
	},
	release: {
		updateAuthority: "none",
		generatePatch: false,
	},
} satisfies ElectrobunConfig;
