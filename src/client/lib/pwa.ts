/**
 * PWA lifecycle helpers: registers the unified root Service Worker at boot
 * (which also powers WebRTC audio range streaming) and tracks installability
 * on Android Chrome (`beforeinstallprompt`) and iOS Safari.
 */

export interface BeforeInstallPromptEvent extends Event {
	prompt(): Promise<void>;
	readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export type PwaInstallState = "unsupported" | "installed" | "prompt" | "ios-manual";

export function isStandalonePwa(): boolean {
	if (typeof window === "undefined") return false;
	const nav = navigator as Navigator & { standalone?: boolean };
	return Boolean(nav.standalone) || window.matchMedia?.("(display-mode: standalone)").matches;
}

export function isIosSafari(): boolean {
	if (typeof navigator === "undefined") return false;
	const ua = navigator.userAgent || "";
	const isIos = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
	const isOtherIosBrowser = /CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
	return isIos && !isOtherIosBrowser;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let initialized = false;
let swRegistered = false;

export function registerPwaServiceWorker(): void {
	if (swRegistered) return;
	if (typeof window === "undefined" || !("serviceWorker" in navigator) || !window.isSecureContext) return;
	swRegistered = true;
	const dev = import.meta.env.DEV;
	navigator.serviceWorker
		.register(dev ? "/remote-stream-sw.ts" : "/remote-stream-sw.js", {
			scope: "/",
			type: dev ? "module" : "classic",
			updateViaCache: "none",
		})
		.catch((err: Error) => {
			console.warn("[PWA] Service worker registration failed:", err.message);
		});
}

export function initPwaInstall(onChange: (state: PwaInstallState) => void): void {
	if (initialized || typeof window === "undefined") return;
	initialized = true;

	const emit = () => {
		if (isStandalonePwa()) onChange("installed");
		else if (deferredPrompt) onChange("prompt");
		else if (isIosSafari()) onChange("ios-manual");
		else onChange("unsupported");
	};

	window.addEventListener("beforeinstallprompt", (event) => {
		event.preventDefault();
		deferredPrompt = event as BeforeInstallPromptEvent;
		emit();
	});

	window.addEventListener("appinstalled", () => {
		deferredPrompt = null;
		onChange("installed");
	});

	emit();
}

export async function triggerPwaInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
	const promptEvent = deferredPrompt;
	if (!promptEvent) return "unavailable";
	deferredPrompt = null;
	await promptEvent.prompt();
	const choice = await promptEvent.userChoice;
	return choice.outcome;
}
