/**
 * Fallback types for the Electrobun 2.x SDK (paired with Hutch 0.31 / electrobun 2.0.8).
 *
 * Electrobun 2 does not ship its API through npm: `pnpm desktop:prepare` projects the
 * SDK into the git-ignored `.hutch/devkit`. tsconfig "paths" prefers that copy and only
 * falls back to this file when it is missing (CI, fresh checkouts), so the shell in
 * src/bun/ still typechecks there.
 *
 * Only the surface this project uses is declared, with the SDK's own signatures. If the
 * desktop shell starts using another API, add it here as well.
 */
import type { EventEmitter } from "node:events";

export type MenuItemConfig =
	| { type: "divider" | "separator" }
	| {
			type: "normal";
			label: string;
			tooltip?: string;
			action?: string;
			data?: unknown;
			submenu?: Array<MenuItemConfig>;
			enabled?: boolean;
			checked?: boolean;
			hidden?: boolean;
	  };

export type WindowOptionsType = {
	activate?: boolean;
	title: string;
	frame: { x?: number; y?: number; width: number; height: number };
	url: string | null;
	html: string | null;
	preload: string | null;
	viewsRoot: string | null;
	renderer: "native" | "cef";
	titleBarStyle: "hidden" | "hiddenInset" | "default";
	transparent: boolean;
	passthrough: boolean;
	spellCheck: boolean;
	hidden?: boolean;
	navigationRules: string | null;
	/** Disables RPC for untrusted (remote) content; only event emission is allowed. */
	sandbox: boolean;
};

export declare class BrowserView {
	id: number;
	executeJavascript(js: string): void;
}

export declare class BrowserWindow {
	id: number;
	title: string;
	webviewId: number;
	constructor(options?: Partial<WindowOptionsType>);
	get webview(): BrowserView;
	setTitle(title: string): void;
	close(): void;
	activate(): void;
	focus(): void;
	show(): void;
	hide(): void;
	minimize(): void;
	unminimize(): void;
	isMinimized(): boolean;
	on(name: string, handler: (event: unknown) => void): void;
}

export type TrayOptions = {
	title?: string;
	image?: string;
	template?: boolean;
	width?: number;
	height?: number;
};

export declare class Tray {
	/** 0 when the platform could not create a native tray icon. */
	id: number;
	visible: boolean;
	constructor(options?: TrayOptions);
	setTitle(title: string): void;
	setImage(imgPath: string): void;
	setMenu(menu: Array<MenuItemConfig>): void;
	setVisible(visible: boolean): void;
	on(name: "tray-clicked", handler: (event: unknown) => void): void;
	remove(): void;
}

export type BuildConfigType = {
	defaultRenderer: "native" | "cef";
	availableRenderers: ("native" | "cef")[];
	channel: "dev" | "canary" | "stable";
	isPackaged: boolean;
	runtime?: {
		activateOnLaunch?: boolean;
		exitOnLastWindowClosed?: boolean;
		rpcTransport?: "websocket" | "native";
		[key: string]: unknown;
	};
};

export declare const BuildConfig: {
	get(): Promise<BuildConfigType>;
	getSync(): BuildConfigType;
};

export declare namespace Utils {
	function openExternal(url: string): boolean;
	function openPath(path: string): boolean;
	function quit(code?: number): boolean;
	const paths: {
		readonly home: string;
		readonly appData: string;
		readonly config: string;
		readonly cache: string;
		readonly temp: string;
		readonly logs: string;
		readonly userData: string;
		readonly userCache: string;
		readonly userLogs: string;
	};
}

type BundlerOptions = {
	external?: string[];
	define?: Record<string, string>;
	alias?: Record<string, string>;
	minify?: boolean;
	sourcemap?: boolean | "inline" | "external" | "linked";
	target?: string | string[];
};

type PlatformRenderOptions = {
	bundleCEF?: boolean;
	bundleWGPU?: boolean;
	defaultRenderer?: "native" | "cef";
	chromiumFlags?: Record<string, string | boolean>;
};

export interface ElectrobunConfig {
	app: {
		name: string;
		identifier: string;
		version: string;
		description?: string;
		urlSchemes?: string[];
	};
	build?: {
		mainProcess?: "bun" | "cottontail" | "zig" | "rust" | "go" | "odin";
		bun?: { entrypoint?: string } & BundlerOptions;
		views?: Record<string, { entrypoint: string } & BundlerOptions & { format?: "esm" | "cjs" | "iife" }>;
		copy?: { [sourcePath: string]: string };
		buildFolder?: string;
		artifactFolder?: string;
		watch?: string[];
		watchIgnore?: string[];
		mac?: PlatformRenderOptions & {
			bundleMode?: "self-extracting" | "expanded";
			codesign?: boolean;
			createDmg?: boolean;
			notarize?: boolean;
			entitlements?: Record<string, boolean | string | string[]>;
			icons?: string;
		};
		win?: PlatformRenderOptions & {
			codesign?: boolean;
			icon?: string;
		};
		linux?: PlatformRenderOptions & {
			icon?: string;
		};
	};
	runtime?: {
		activateOnLaunch?: boolean;
		exitOnLastWindowClosed?: boolean;
		rpcTransport?: "websocket" | "native";
		[key: string]: unknown;
	};
	scripts?: {
		preBuild?: string;
		postBuild?: string;
		postWrap?: string;
		postPackage?: string;
	};
	release?: {
		updateAuthority?: "direct" | "external" | "none";
		baseUrl?: string;
		generatePatch?: boolean;
	};
}

declare const Electrobun: {
	BrowserWindow: typeof BrowserWindow;
	Tray: typeof Tray;
	Utils: typeof Utils;
	BuildConfig: typeof BuildConfig;
	/** Global event bus; per-object events are named `<event>-<id>`. */
	events: EventEmitter;
};

export default Electrobun;
