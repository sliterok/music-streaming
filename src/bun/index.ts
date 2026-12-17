import path from "node:path";
import Electrobun, { BrowserWindow, BuildConfig, Tray, Utils, type MenuItemConfig } from "electrobun/main";
import { startLocalP2PServer, type LocalServerHandle } from "../engine/local-server.ts";
import { isOpenableExternalUrl } from "../engine/open-external.ts";
import { formatTrayStats } from "./tray-format.ts";

const APP_TITLE = "Torrent Radio";
const TRAY_REFRESH_MS = 3000;
const SHUTDOWN_TIMEOUT_MS = 4000;

function resolveConfiguredVdsUrl(): string {
	const runtimeEnv = process.env.VDS_URL || process.env.APP_URL;
	if (runtimeEnv?.trim()) return runtimeEnv.trim().replace(/\/+$/, "");
	try {
		const embedded = BuildConfig.getSync().runtime?.vdsUrl;
		if (typeof embedded === "string" && embedded.trim()) return embedded.trim().replace(/\/+$/, "");
	} catch {}
	return "http://localhost:3000";
}

function trayIconPath(): string {
	// Copied into the bundle by `build.copy` in electrobun.config.ts.
	return process.platform === "win32" ? "views://assets/tray-icon.ico" : "views://assets/tray-icon.png";
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		promise.finally(() => {
			clearTimeout(timer);
			resolve();
		});
	});
}

async function bootstrapDesktopShell() {
	const vdsUrl = resolveConfiguredVdsUrl();
	let mainWindow: BrowserWindow | null = null;
	let tray: Tray | null = null;
	let trayTimer: ReturnType<typeof setInterval> | null = null;
	let isQuitting = false;
	let shutdownPromise: Promise<void> | null = null;

	const runInPage = (js: string) => {
		try {
			mainWindow?.webview?.executeJavascript(js);
		} catch {}
	};

	const server: LocalServerHandle = await startLocalP2PServer({
		port: 0,
		vdsUrl,
		shell: "electrobun",
		settingsPath: path.join(Utils.paths.userData, "engine-settings.json"),
		openExternal: (url) => Utils.openExternal(url),
		onAuthCallback: (result) => {
			revealWindow();
			runInPage(`window.__torrentRadioShell && window.__torrentRadioShell.checkPendingAuth(${JSON.stringify(result.ok)})`);
		},
	});

	console.log(`[Torrent Radio Desktop] Local P2P Engine bound to http://${server.host}:${server.port}`);
	console.log(`[Torrent Radio Desktop] Loading Web UI from ${vdsUrl}`);

	const shutdownEngine = (): Promise<void> => {
		if (!shutdownPromise) shutdownPromise = withTimeout(server.close(), SHUTDOWN_TIMEOUT_MS);
		return shutdownPromise;
	};

	const trayAvailable = () => Boolean(tray && tray.id !== 0);

	async function quitApp() {
		if (isQuitting) return;
		isQuitting = true;
		if (trayTimer) clearInterval(trayTimer);
		try {
			tray?.remove();
		} catch {}
		await shutdownEngine();
		try {
			Utils.quit();
		} catch {
			process.exit(0);
		}
	}

	function createMainWindow(): BrowserWindow {
		const win = new BrowserWindow({
			title: APP_TITLE,
			url: server.launchUrl,
			sandbox: true,
			frame: { width: 1240, height: 820 },
		});

		// Closing the window keeps the engine alive in the tray so it can keep serving remote devices.
		win.on("will-close", (event) => {
			if (isQuitting || !trayAvailable()) return;
			(event as { response: { allow: boolean } }).response = { allow: false };
			win.hide();
		});
		win.on("close", () => {
			if (mainWindow === win) mainWindow = null;
			if (!isQuitting && !trayAvailable()) void quitApp();
		});

		// target="_blank" links and window.open (magnets, release pages) go to the OS handler.
		Electrobun.events.on(`new-window-open-${win.webviewId}`, (event: { data?: { detail?: unknown } }) => {
			const detail = event?.data?.detail;
			const url = typeof detail === "string" ? detail : (detail as { url?: unknown } | undefined)?.url;
			if (isOpenableExternalUrl(url)) Utils.openExternal(url);
		});

		return win;
	}

	function revealWindow(tab?: string) {
		if (!mainWindow) {
			mainWindow = createMainWindow();
		} else {
			mainWindow.show();
			if (mainWindow.isMinimized()) mainWindow.unminimize();
			mainWindow.activate();
		}
		if (tab) runInPage(`window.__torrentRadioShell && window.__torrentRadioShell.openTab(${JSON.stringify(tab)})`);
	}

	function buildTrayMenu(): MenuItemConfig[] {
		let statsLabel = "Torrent stats unavailable";
		try {
			statsLabel = formatTrayStats(server.getTrayStats());
		} catch {}
		return [
			{ type: "normal", label: statsLabel, action: "stats" },
			{ type: "divider" },
			{ type: "normal", label: "Open in App", action: "open-app" },
			{ type: "normal", label: "Open in Browser", action: "open-browser" },
			{ type: "divider" },
			{ type: "normal", label: "Quit", action: "quit" },
		];
	}

	function setupTray() {
		try {
			tray = new Tray({ title: "", image: trayIconPath(), template: false, width: 18, height: 18 });
		} catch (err) {
			console.warn("[Torrent Radio Desktop] Tray unavailable:", err);
			tray = null;
			return;
		}
		if (!trayAvailable()) {
			tray = null;
			return;
		}
		const activeTray = tray;
		if (!activeTray) return;
		activeTray.setMenu(buildTrayMenu());
		trayTimer = setInterval(() => {
			if (!isQuitting) activeTray.setMenu(buildTrayMenu());
		}, TRAY_REFRESH_MS);

		activeTray.on("tray-clicked", (event) => {
			const action = (event as { data?: { action?: string } })?.data?.action ?? "";
			switch (action) {
				case "stats":
					revealWindow("engine");
					break;
				case "open-app":
				case "":
					revealWindow();
					break;
				case "open-browser":
					Utils.openExternal(server.browserUrl);
					break;
				case "quit":
					void quitApp();
					break;
			}
		});
	}

	mainWindow = createMainWindow();
	setupTray();

	Electrobun.events.on("before-quit", () => {
		isQuitting = true;
		void shutdownEngine();
	});
	// macOS: clicking the dock icon brings the hidden window back.
	Electrobun.events.on("reopen", () => revealWindow());

	const onSignal = () => {
		void quitApp();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
}

bootstrapDesktopShell().catch((err) => {
	console.error("[Torrent Radio Desktop] Fatal startup error:", err);
	try {
		Utils.quit();
	} catch {
		process.exit(1);
	}
});
