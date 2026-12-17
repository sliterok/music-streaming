import Electrobun, { BrowserWindow, BuildConfig, Utils } from "electrobun/main";
import { startLocalP2PServer } from "../../local-server.js";

function resolveConfiguredVdsUrl(): string {
	const runtimeEnv = process.env.VDS_URL || process.env.APP_URL;
	if (runtimeEnv && runtimeEnv.trim()) {
		return runtimeEnv.trim().replace(/\/+$/, "");
	}
	try {
		const buildCfg = BuildConfig.getSync();
		const embedded = buildCfg.runtime?.vdsUrl;
		if (typeof embedded === "string" && embedded.trim()) {
			return embedded.trim().replace(/\/+$/, "");
		}
	} catch {}
	return "http://localhost:3000";
}

async function bootstrapDesktopShell() {
	const vdsUrl = resolveConfiguredVdsUrl();

	const localServer = await startLocalP2PServer({
		port: 0,
		vdsUrl,
	});

	console.log(
		`[Torrent Radio Desktop] Local P2P Engine bound to http://${localServer.host}:${localServer.port}`,
	);
	console.log(`[Torrent Radio Desktop] Loading Web UI from ${vdsUrl}`);

	let isShuttingDown = false;
	const shutdown = async () => {
		if (isShuttingDown) return;
		isShuttingDown = true;
		try {
			await localServer.close();
		} catch {}
	};

	const mainWindow = new BrowserWindow({
		title: "Torrent Radio",
		url: localServer.launchUrl,
		sandbox: true,
		frame: {
			width: 1240,
			height: 820,
		},
	});

	Electrobun.events.on("before-quit", () => {
		void shutdown();
	});

	mainWindow.on("close", async () => {
		await shutdown();
		try {
			Utils.quit();
		} catch {
			process.exit(0);
		}
	});

	process.on("SIGINT", async () => {
		await shutdown();
		process.exit(0);
	});
	process.on("SIGTERM", async () => {
		await shutdown();
		process.exit(0);
	});
}

bootstrapDesktopShell().catch((err) => {
	console.error("[Torrent Radio Desktop] Fatal startup error:", err);
	try {
		Utils.quit();
	} catch {
		process.exit(1);
	}
});
