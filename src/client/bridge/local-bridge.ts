import type { RpcParams } from "../../shared/rtc-protocol.ts";
import type {
	EngineStatsPayload,
	EngineStatus,
	LocalHealthPayload,
	MasterRelayStatus,
	PlaybackReport,
	ReleaseFilesPayload,
	ReleaseRef,
	SeedingConfig,
	SeedingStats,
} from "../../shared/types.ts";
import type { EngineBridge } from "./types.ts";

const SESSION_PORT_KEY = "radio_local_port";
const SESSION_TOKEN_KEY = "radio_local_token";
const SESSION_SHELL_KEY = "radio_local_shell";

export interface LocalBridgeParams {
	port: number;
	token: string;
	/** True when the page runs inside the Electrobun desktop WebView. */
	embedded: boolean;
}

/** Reads `?port=&token=&shell=1` once, moves them to sessionStorage and cleans the address bar. */
export function readLocalBridgeParams(): LocalBridgeParams | null {
	const params = new URLSearchParams(window.location.search);
	const urlPort = params.get("port");
	const urlToken = params.get("token");
	const urlShell = params.get("shell");

	if (urlPort && urlToken) {
		sessionStorage.setItem(SESSION_PORT_KEY, urlPort);
		sessionStorage.setItem(SESSION_TOKEN_KEY, urlToken);
		if (urlShell === "1") sessionStorage.setItem(SESSION_SHELL_KEY, "1");
		else sessionStorage.removeItem(SESSION_SHELL_KEY);
		params.delete("port");
		params.delete("token");
		params.delete("shell");
		const rest = params.toString();
		window.history.replaceState({}, document.title, rest ? `${window.location.pathname}?${rest}` : window.location.pathname);
	}

	const port = parseInt(urlPort || sessionStorage.getItem(SESSION_PORT_KEY) || "0", 10);
	const token = urlToken || sessionStorage.getItem(SESSION_TOKEN_KEY);
	if (!token || !(port > 0 && port <= 65535)) return null;
	return { port, token, embedded: sessionStorage.getItem(SESSION_SHELL_KEY) === "1" };
}

export class LocalBridge implements EngineBridge {
	readonly kind = "local" as const;
	readonly baseUrl: string;
	readonly embedded: boolean;
	private readonly token: string;
	readonly health: LocalHealthPayload;

	private constructor(params: LocalBridgeParams, health: LocalHealthPayload) {
		this.baseUrl = `http://127.0.0.1:${params.port}`;
		this.token = params.token;
		this.embedded = params.embedded;
		this.health = health;
	}

	static async connect(params: LocalBridgeParams): Promise<LocalBridge | null> {
		try {
			const res = await fetch(`http://127.0.0.1:${params.port}/health`, {
				headers: { "X-Local-Token": params.token },
			});
			if (!res.ok) return null;
			const health = (await res.json()) as LocalHealthPayload;
			return new LocalBridge(params, health);
		} catch (err) {
			console.warn("Local P2P bridge unreachable, falling back to Demo Mode:", (err as Error).message);
			return null;
		}
	}

	private async call<T>(path: string, body?: unknown): Promise<T> {
		const init: RequestInit = { headers: { "X-Local-Token": this.token } };
		if (body !== undefined) {
			init.method = "POST";
			init.headers = { "X-Local-Token": this.token, "Content-Type": "application/json" };
			init.body = JSON.stringify(body);
		}
		const res = await fetch(`${this.baseUrl}${path}`, init);
		if (!res.ok) {
			let message = `Local engine request failed (${res.status})`;
			try {
				const payload = (await res.json()) as { error?: string };
				if (payload.error) message = payload.error;
			} catch {}
			throw new Error(message);
		}
		return (await res.json()) as T;
	}

	private withToken(path: string): string {
		return `${this.baseUrl}${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(this.token)}`;
	}

	getStatus = () => this.call<EngineStatus>("/status");
	getCurrentFiles = () => this.call<ReleaseFilesPayload>("/current/files");
	enqueueCandidates = (body: RpcParams["candidates"]) => this.call<EngineStatus>("/candidates", body);
	setModes = (body: RpcParams["modes"]) => this.call<EngineStatus>("/modes", body);
	skip = () => this.call<EngineStatus>("/skip", {});
	skipRelease = () => this.call<EngineStatus>("/skip-release", {});
	play = (body: RpcParams["play"]) => this.call<EngineStatus>("/play", body);
	inspect = (release: ReleaseRef) => this.call<ReleaseFilesPayload>("/inspect", { release });
	ack = async (body: RpcParams["ack"]) => {
		await this.call<unknown>("/ack", body);
	};
	claim = (body: RpcParams["claim"]) => this.call<EngineStatus>("/player/claim", body);
	reportPlayback = async (report: PlaybackReport) => {
		await this.call<unknown>("/player/progress", report);
	};

	streamUrl(slotId: number): string {
		return this.withToken(`/stream?slotId=${slotId}`);
	}

	// Audio comes from 127.0.0.1: the engine's own prefetching is all that is needed.
	resolveTrackUrl = async (slotId: number) => this.streamUrl(slotId);
	preloadTrack(): boolean {
		return false;
	}
	isPreloaded(): boolean {
		return true;
	}
	retainTracks(): void {}
	setPlayhead(): void {}
	streamFailed(): boolean {
		return false;
	}

	resolveCoverUrl = async (status: EngineStatus) => {
		if (!status.slotId) return null;
		return this.withToken(
			`/cover?torrentId=${status.dbId || 0}&slotId=${status.slotId}&f=${encodeURIComponent(status.trackDir || "")}`,
		);
	};

	// ----- Desktop-only controls (Engine tab, auth hand-off, external links) -----
	getEngineStats = () => this.call<EngineStatsPayload>("/engine/stats");
	setSeeding = (config: SeedingConfig) => this.call<SeedingStats>("/engine/seeding", config);
	clearSeedCache = () => this.call<SeedingStats>("/engine/cache/clear", {});
	removeCachedTorrent = (infoHash: string) => this.call<SeedingStats>("/engine/cache/remove", { infoHash });
	setMasterSession = (sessionToken: string | null) => this.call<MasterRelayStatus>("/master/session", { sessionToken });
	kickSlave = (peerId: string) => this.call<MasterRelayStatus>("/master/kick", { peerId });
	reclaimMaster = () => this.call<MasterRelayStatus>("/master/reclaim", {});
	startDesktopAuth = () => this.call<{ ok: boolean; url: string }>("/auth/start", {});
	takePendingAuth = () => this.call<{ ticket?: string | null; error?: string | null }>("/auth/pending");
	openExternal = (url: string) => this.call<{ ok: boolean }>("/open-external", { url });
}
