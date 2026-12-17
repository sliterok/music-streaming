import path from "node:path";
import Electrobun, { BrowserWindow, BuildConfig, Tray, Utils, type MenuItemConfig } from "electrobun/main";
import { startLocalP2PServer, type LocalServerHandle } from "../engine/local-server.ts";
import { isOpenableExternalUrl } from "../engine/open-external.ts";
import { formatTrayStats, formatTrayTooltip } from "./tray-format.ts";
import { disposeWindowsTrayMenu, showWindowsTrayMenu } from "./win-tray-menu.ts";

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
		if (trayTimer) {
			clearInterval(trayTimer);
			trayTimer = null;
		}
		disposeWindowsTrayMenu();
		try {
			tray?.remove();
		} catch {}
		try {
			mainWindow?.close();
		} catch {}
		await shutdownEngine();
		try {
			Utils.quit(0);
			setTimeout(() => {
				process.exit(0);
			}, 1500).unref();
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

	function getTrayStatsLabel(): string {
		try {
			return formatTrayStats(server.getTrayStats());
		} catch {
			return "Torrent stats unavailable";
		}
	}

	function buildTrayMenu(statsLabel = getTrayStatsLabel()): MenuItemConfig[] {
		return [
			{ type: "normal", label: statsLabel, action: "stats" },
			{ type: "divider" },
			{ type: "normal", label: "Open in App", action: "open-app" },
			{ type: "normal", label: "Open in Browser", action: "open-browser" },
			{ type: "divider" },
			{ type: "normal", label: "Quit", action: "quit" },
		];
	}

	function handleTrayAction(action: string) {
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
	}

	function setupTray() {
		const isWindows = process.platform === "win32";
		const initialStats = getTrayStatsLabel();
		const initialTooltip = isWindows ? formatTrayTooltip(APP_TITLE, initialStats) : "";
		try {
			tray = new Tray({
				title: initialTooltip,
				image: trayIconPath(),
				template: false,
				width: 18,
				height: 18,
			});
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

		if (isWindows) {
			// Electrobun 2.0.8 sets MNS_NOTIFYBYPOS on Windows tray menus, silently dropping
			// every menu click (blackboardsh/electrobun#649). Skip setMenu() so clicks emit
			// "tray-clicked" and render our own native Win32 popup menu instead.
			let lastTooltip = initialTooltip;
			trayTimer = setInterval(() => {
				if (isQuitting) return;
				const nextTooltip = formatTrayTooltip(APP_TITLE, getTrayStatsLabel());
				if (nextTooltip !== lastTooltip) {
					lastTooltip = nextTooltip;
					activeTray.setTitle(nextTooltip);
				}
			}, TRAY_REFRESH_MS);

			activeTray.on("tray-clicked", () => {
				if (isQuitting) return;
				void showWindowsTrayMenu(buildTrayMenu()).then((action) => {
					if (action && !isQuitting) handleTrayAction(action);
				});
			});
			return;
		}

		let lastStatsLabel = initialStats;
		activeTray.setMenu(buildTrayMenu(lastStatsLabel));
		trayTimer = setInterval(() => {
			if (isQuitting) return;
			const nextStats = getTrayStatsLabel();
			if (nextStats !== lastStatsLabel) {
				lastStatsLabel = nextStats;
				activeTray.setMenu(buildTrayMenu(nextStats));
			}
		}, TRAY_REFRESH_MS);

		activeTray.on("tray-clicked", (event) => {
			const action = (event as { data?: { action?: string } })?.data?.action ?? "";
			handleTrayAction(action);
		});
	}

	mainWindow = createMainWindow();
	setupTray();

	Electrobun.events.on("before-quit", () => {
		isQuitting = true;
		if (trayTimer) {
			clearInterval(trayTimer);
			trayTimer = null;
		}
		disposeWindowsTrayMenu();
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
