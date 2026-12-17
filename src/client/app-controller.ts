import {
	SHUFFLE_MODES,
	LOOP_MODES,
	isLoopMode,
	isShuffleMode,
	type AudioFileEntry,
	type DemoStatus,
	type EngineEvents,
	type EngineStatsPayload,
	type EngineStatus,
	type FavoriteItem,
	type LoopMode,
	type ReleaseItem,
	type ReleaseRef,
	type ReleaseStatus,
	type SeedingConfig,
	type ShuffleMode,
	type UserProfile,
} from "../shared/types.ts";
import { ApiError, setGuestIdentity, vds, type ConstructorFilter } from "./api/vds.ts";
import { AudioEngine } from "./audio/audio-engine.ts";
import { LocalBridge, readLocalBridgeParams } from "./bridge/local-bridge.ts";
import { SlaveBridge, type RemoteLinkSnapshot, type RemoteLinkState } from "./bridge/slave-bridge.ts";
import type { EngineBridge } from "./bridge/types.ts";
import { copyText } from "./lib/clipboard.ts";
import { isMobileScreen, myDeviceId, myDeviceName } from "./lib/device.ts";
import { computeHueFromString, formatYearRange } from "./lib/format.ts";
import {
	DEFAULT_RELEASE_URL,
	TAB_IDS,
	emptyTuner,
	isGitHubUser,
	store,
	type AppMode,
	type AppState,
	type LibraryState,
	type TabId,
	type ToastType,
} from "./state/app-state.ts";

declare global {
	interface Window {
		/** Hooks the Electrobun shell calls through `executeJavascript`. */
		__torrentRadioShell?: {
			openTab(tab: string): void;
			checkPendingAuth(ok?: boolean): void;
		};
	}
}

/** The local engine is on 127.0.0.1, so polling is cheap; it also bounds the playback-handover delay. */
const POLL_INTERVAL_MS = 2500;
const ENGINE_STATS_INTERVAL_MS = 1500;
const PROGRESS_REPORT_MS = 5000;
const AUTH_POLL_MS = 2000;
const AUTH_POLL_LIMIT_MS = 5 * 60_000;
const MASTER_SESSION_REFRESH_MS = 12 * 3600_000;
const TOAST_MS = 2800;
const LOW_CANDIDATES = 4;

const EMPTY_EVENTS: EngineEvents = { deadReleaseIds: [], discoveredFiles: [] };

const SHELL_TABS: Record<string, TabId> = {
	engine: "tabEngine",
	player: "tabPlayer",
	library: "tabReleases",
	history: "tabHistory",
	favorites: "tabFavorites",
	tuner: "tabConstructor",
};

interface ApplyOptions {
	/** False when the status may predate this device's own playback claim. */
	allowHandover: boolean;
	/** Mode epoch captured when the status was requested. */
	modeEpoch?: number;
}

export type ReleaseFilesResult = { kind: "files"; files: AudioFileEntry[] } | { kind: "empty" } | { kind: "desktop-required" };

export function toReleaseRef(release: ReleaseItem | ReleaseRef): ReleaseRef {
	return {
		id: release.id ?? null,
		title: release.title,
		magnet: release.magnet,
		genre: release.genre ?? null,
		year: release.year ?? null,
		year_start: release.year_start ?? null,
		year_end: release.year_end ?? null,
	};
}

function demoToEngineStatus(demo: DemoStatus): EngineStatus {
	return {
		slotId: null,
		dbId: demo.dbId,
		title: demo.title,
		releaseTitle: demo.releaseTitle,
		trackTitle: demo.trackTitle,
		trackArtist: demo.trackArtist,
		filename: demo.filename,
		magnet: demo.magnet,
		genre: demo.genre,
		year: demo.year,
		year_start: demo.year_start,
		year_end: demo.year_end,
		peers: demo.peers,
		downloadSpeed: demo.downloadSpeed,
		uploadSpeed: 0,
		progress: demo.progress,
		nextTrackReady: demo.nextTrackReady,
		nextSlotId: null,
		next: null,
		isInitializing: false,
		candidateCount: 0,
		shuffleMode: demo.shuffleMode,
		loopMode: demo.loopMode,
		trackDir: "",
		hasSlot: false,
		lastError: null,
		activeDeviceId: demo.activeDeviceId,
		activeDeviceName: null,
		events: EMPTY_EVENTS,
	};
}

/** The status the engine will report once its prefetched track becomes current. */
function promoteNext(status: EngineStatus): EngineStatus | null {
	const next = status.next;
	if (!next || !status.nextSlotId || !status.nextTrackReady) return null;
	return {
		...status,
		slotId: next.slotId,
		dbId: next.dbId,
		title: next.title,
		releaseTitle: next.releaseTitle,
		trackTitle: next.trackTitle,
		trackArtist: next.trackArtist,
		filename: next.filename,
		trackDir: next.trackDir,
		magnet: next.magnet,
		genre: next.genre,
		year: next.year,
		year_start: next.year_start,
		year_end: next.year_end,
		progress: 0,
		nextTrackReady: false,
		nextSlotId: null,
		next: null,
		hasSlot: true,
		events: EMPTY_EVENTS,
	};
}

function parseTunerSettings(raw: unknown): ConstructorFilter | null {
	try {
		let parsed = (typeof raw === "string" ? JSON.parse(raw) : raw) as Record<string, unknown> | null;
		if (!parsed || typeof parsed !== "object") return null;
		const nested = parsed.genreConstructor as Record<string, unknown> | undefined;
		const toYear = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
		const yearFrom = toYear(parsed.yearFrom) ?? toYear(nested?.yearFrom);
		const yearTo = toYear(parsed.yearTo) ?? toYear(nested?.yearTo);
		if (nested && typeof nested === "object") parsed = nested;
		const groups = Array.isArray(parsed.groups)
			? parsed.groups
					.filter((g): g is { operator?: unknown; genres?: unknown } => typeof g === "object" && g !== null)
					.map((g) => ({
						operator: g.operator === "AND" ? ("AND" as const) : ("OR" as const),
						genres: Array.isArray(g.genres) ? g.genres.filter((x): x is string => typeof x === "string") : [],
					}))
			: [];
		return { conjunction: parsed.conjunction === "OR" ? "OR" : "AND", groups, yearFrom, yearTo };
	} catch (err) {
		console.warn("Failed to parse filter_json", err);
		return null;
	}
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class AppController {
	readonly audio: AudioEngine;
	private local: LocalBridge | null = null;
	private remote: SlaveBridge | null = null;
	private bridge: EngineBridge | null = null;

	// Playback bookkeeping
	private wantPlaying = false;
	private loadedSlotId: number | null = null;
	private loadingSlotId: number | null = null;
	private loadToken = 0;
	private lastSeenSlotId: number | null = null;
	private lastEngineStatus: EngineStatus | null = null;
	private advancing = false;
	private claimInFlight = false;
	private claimEpoch = 0;
	private modeEpoch = 0;
	private modesInFlight = 0;
	private coverKey: string | null = null;

	// Catalog bookkeeping
	private currentHistoryId: number | null = null;
	private skipNextHistoryRecord = false;
	private historySlotId: number | null = null;
	private readonly slotMeta = new Map<number, EngineStatus>();
	private recentCandidateIds: number[] = [];
	private feeding = false;
	private syncingEvents = false;
	private statusInFlight = false;
	private drawerFetching = false;
	private drawerTorrentId: number | null | undefined = undefined;
	private historySeq = 0;
	private librarySeq = 0;
	private lastVolume = 0.9;
	private toastSeq = 0;
	private lastRemoteState: RemoteLinkState | null = null;

	// Timers
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private progressTimer: ReturnType<typeof setInterval> | null = null;
	private engineStatsTimer: ReturnType<typeof setInterval> | null = null;
	private volumeTimer: ReturnType<typeof setTimeout> | null = null;
	private tunerTimer: ReturnType<typeof setTimeout> | null = null;
	private searchTimer: ReturnType<typeof setTimeout> | null = null;
	private authPollTimer: ReturnType<typeof setInterval> | null = null;

	constructor() {
		this.audio = new AudioEngine();
		this.audio.allowPreroll = () => store.get().loopMode !== "track";
	}

	private get mode(): AppMode {
		return store.get().mode;
	}

	// ==================== Boot ====================

	async init() {
		this.bindAudioEvents();
		this.setupMediaSession();
		this.bindGlobalEvents();
		this.installShellHooks();
		this.applyVolume(0.9, false);
		document.body.classList.add("is-demo-mode");

		try {
			const params = readLocalBridgeParams();
			// Resolve identity first so the parallel requests below share one guest profile.
			await this.fetchCurrentUser();
			const [config, local] = await Promise.all([
				vds.getConfig().catch(() => null),
				params ? LocalBridge.connect(params) : Promise.resolve(null),
			]);
			store.set({ config, releaseDownloadUrl: config?.releaseDownloadUrl || DEFAULT_RELEASE_URL });
			if (local) {
				this.local = local;
				this.bridge = local;
				store.set({ embedded: local.embedded });
			}
			this.updateMode();
			this.checkUrlAuthParams();

			await this.loadFavorites();
			void this.loadHistory(true);
			await this.loadFiltersAndSettings();
			void this.loadReleaseCounts();

			if (this.local) {
				void this.syncMasterSession();
				setInterval(() => void this.syncMasterSession(), MASTER_SESSION_REFRESH_MS);
				await this.feedCandidates(false);
				this.startPolling();
			} else {
				this.maybeStartRemote();
			}
			await this.refreshStatus();
		} catch (err) {
			console.error("Init error", err);
		} finally {
			store.set({ ready: true });
		}
	}

	private async loadFiltersAndSettings() {
		try {
			const filters = await vds.getFilters();
			store.set({ genres: filters.genres || [], activeFilter: filters.currentFilter ?? null });
		} catch (err) {
			console.warn("Filters load error", err);
		}
		try {
			const settings = await vds.getUserSettings();
			if (settings) {
				const patch: Partial<AppState> = {};
				if (isShuffleMode(settings.shuffle_mode)) patch.shuffleMode = settings.shuffle_mode;
				if (isLoopMode(settings.loop_mode)) patch.loopMode = settings.loop_mode;
				const tuner = parseTunerSettings(settings.filter_json);
				if (tuner) patch.tuner = tuner;
				store.set(patch);
				if (settings.volume !== undefined && settings.volume !== null) this.applyVolume(settings.volume, false);
			}
		} catch (err) {
			console.warn("Settings load error", err);
		}
		this.scheduleTunerPreview();
	}

	private installShellHooks() {
		window.__torrentRadioShell = {
			openTab: (tab: string) => {
				const id = SHELL_TABS[tab] ?? ((TAB_IDS as readonly string[]).includes(tab) ? (tab as TabId) : null);
				if (id) this.switchTab(id);
			},
			checkPendingAuth: () => {
				void this.checkPendingAuth();
			},
		};
	}

	private updateMode() {
		const prev = this.mode;
		const snapshot = this.remote?.getSnapshot();
		const remoteActive = Boolean(
			snapshot && (snapshot.state === "connected" || (snapshot.state === "connecting" && snapshot.masterOnline)),
		);
		const mode: AppMode = this.local ? "local" : remoteActive ? "slave" : "demo";
		document.body.classList.toggle("is-demo-mode", mode === "demo");
		if (mode === prev) return;
		store.set({ mode });

		if (mode === "slave") {
			this.bridge = this.remote;
			void this.feedCandidates(false);
			void this.refreshStatus();
		} else if (mode === "demo") {
			this.bridge = null;
			this.loadingSlotId = null;
			store.set({ loadingSlotId: null, engineStats: null });
			void this.refreshStatus();
		}
		this.syncEngineStatsPolling();
	}

	// ==================== Identity & sign-in ====================

	private async fetchCurrentUser() {
		try {
			const me = await vds.getMe();
			setGuestIdentity(me.user);
			store.set({ user: me.user, masterOnline: me.masterOnline });
		} catch (err) {
			console.warn("Auth me error", err);
		}
	}

	private checkUrlAuthParams() {
		const params = new URLSearchParams(window.location.search);
		let changed = false;
		if (params.get("login_success")) {
			params.delete("login_success");
			params.delete("user_id");
			changed = true;
			this.toast("Signed in with GitHub — sync active", "success");
		} else if (params.get("auth_error")) {
			const err = params.get("auth_error");
			params.delete("auth_error");
			changed = true;
			this.toast(`GitHub sign-in error: ${err}`, "error");
		} else if (params.get("auth_modal") === "setup") {
			params.delete("auth_modal");
			changed = true;
			void this.openAuthModal();
		}
		if (changed) {
			const rest = params.toString();
			window.history.replaceState({}, document.title, rest ? `${window.location.pathname}?${rest}` : window.location.pathname);
		}
	}

	async openAuthModal() {
		store.set({ authModalOpen: true });
		try {
			store.set({ authConfig: await vds.getAuthConfig() });
		} catch {}
	}

	closeAuthModal() {
		store.set({ authModalOpen: false });
	}

	/** Desktop app: system browser + loopback callback. Browsers: regular redirect flow. */
	async signInWithGitHub() {
		const local = this.local;
		if (!local?.embedded) {
			window.location.href = "/auth/github";
			return;
		}
		store.set({ authFlow: { kind: "starting" } });
		try {
			const { ok, url } = await local.startDesktopAuth();
			store.set({ authFlow: { kind: "waiting-browser", url, opened: ok } });
			this.startAuthPolling();
		} catch (err) {
			store.set({ authFlow: { kind: "idle" } });
			this.toast(`Could not start GitHub sign-in: ${errorMessage(err)}`, "error");
		}
	}

	cancelDesktopSignIn() {
		this.stopAuthPolling();
		store.set({ authFlow: { kind: "idle" } });
	}

	private startAuthPolling() {
		this.stopAuthPolling();
		const startedAt = Date.now();
		this.authPollTimer = setInterval(() => {
			if (Date.now() - startedAt > AUTH_POLL_LIMIT_MS) {
				this.cancelDesktopSignIn();
				return;
			}
			void this.checkPendingAuth();
		}, AUTH_POLL_MS);
	}

	private stopAuthPolling() {
		if (this.authPollTimer) clearInterval(this.authPollTimer);
		this.authPollTimer = null;
	}

	private async checkPendingAuth() {
		const local = this.local;
		if (!local) return;
		let pending: { ticket?: string | null; error?: string | null };
		try {
			pending = await local.takePendingAuth();
		} catch {
			return;
		}
		if (pending.ticket) {
			this.stopAuthPolling();
			try {
				const res = await vds.exchangeTicket(pending.ticket);
				await this.afterSignIn(res.user, "Signed in with GitHub — sync active");
			} catch (err) {
				store.set({ authFlow: { kind: "idle" } });
				this.toast(`GitHub sign-in failed: ${errorMessage(err)}`, "error");
			}
		} else if (pending.error) {
			this.stopAuthPolling();
			store.set({ authFlow: { kind: "idle" } });
			this.toast(`GitHub sign-in error: ${pending.error}`, "error");
		}
	}

	async devLogin() {
		try {
			const res = await vds.devLogin();
			if (res.success) await this.afterSignIn(res.user, `Signed in as ${res.user.display_name}`);
		} catch (err) {
			this.toast(`Demo login failed: ${errorMessage(err)}`, "error");
		}
	}

	async saveOAuthConfig(clientId: string, clientSecret: string) {
		if (!clientId || !clientSecret) {
			this.toast("Enter both Client ID and Client Secret", "error");
			return;
		}
		try {
			await vds.saveAuthConfig(clientId, clientSecret);
			this.toast("GitHub OAuth credentials saved", "success");
			await this.openAuthModal();
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	private async afterSignIn(user: UserProfile, message: string) {
		setGuestIdentity(user);
		store.set({ user, authModalOpen: false, authFlow: { kind: "idle" } });
		this.toast(message, "success");
		await this.fetchCurrentUser();
		void this.loadHistory(true);
		void this.loadFavorites();
		void this.loadReleaseCounts();
		await this.syncMasterSession();
		this.maybeStartRemote();
		void this.refreshStatus();
	}

	async logout() {
		const ok = await this.confirm({
			title: "Sign Out?",
			message: "You will switch back to a local guest session on this browser.",
			confirmLabel: "Sign Out",
			danger: true,
		});
		if (!ok) return;
		try {
			await vds.logout();
			if (this.local) await this.local.setMasterSession(null).catch(() => {});
			this.stopRemote();
			setGuestIdentity(null);
			store.set({ user: null, authModalOpen: false });
			await this.fetchCurrentUser();
			void this.loadHistory(true);
			void this.loadFavorites();
			void this.loadReleaseCounts();
			void this.refreshStatus();
			this.toast("Signed out");
		} catch (err) {
			console.error("Logout error", err);
		}
	}

	/** Hands a signed session token to the desktop engine so it can serve this account's devices. */
	private async syncMasterSession() {
		const local = this.local;
		if (!local || !isGitHubUser(store.get().user)) return;
		try {
			const { sessionToken } = await vds.getSessionToken();
			const master = await local.setMasterSession(sessionToken);
			this.patchEngineStats({ master });
		} catch (err) {
			console.warn("Master session sync failed:", errorMessage(err));
		}
	}

	// ==================== Remote (slave) mode ====================

	private maybeStartRemote() {
		if (this.local || this.remote) return;
		if (!isGitHubUser(store.get().user) || !SlaveBridge.isSupported()) return;
		this.remote = new SlaveBridge({
			onStatus: (status) => {
				if (this.bridge === this.remote) this.applyEngineStatus(status, { allowHandover: !this.claimInFlight });
			},
			onLinkChange: (snapshot) => this.onRemoteLink(snapshot),
		});
		this.remote.start();
	}

	private stopRemote() {
		const remote = this.remote;
		if (!remote) return;
		this.remote = null;
		remote.dispose();
		this.lastRemoteState = null;
		store.set({ remote: null });
		this.updateMode();
	}

	private onRemoteLink(snapshot: RemoteLinkSnapshot) {
		const prev = this.lastRemoteState;
		this.lastRemoteState = snapshot.state;
		store.set({
			remote: snapshot,
			masterOnline: snapshot.signaling ? snapshot.masterOnline : store.get().masterOnline,
		});
		if (snapshot.state === "connected" && prev !== "connected") {
			this.toast(`Streaming from ${snapshot.masterName || "your desktop"} over WebRTC`, "success");
		} else if (snapshot.state === "kicked" && prev !== "kicked") {
			if (this.wantPlaying) this.pausePlayback(true);
			this.toast("This device was disconnected by your desktop", "error");
		}
		this.updateMode();
	}

	reconnectRemote() {
		this.remote?.reconnect();
	}

	// ==================== Engine status ====================

	async refreshStatus() {
		if (this.statusInFlight) return;
		this.statusInFlight = true;
		try {
			const bridge = this.bridge;
			if (!bridge) {
				const demo = await vds.getStatus();
				if (!this.bridge) this.applyDemoStatus(demo);
				return;
			}
			const claimEpoch = this.claimEpoch;
			const modeEpoch = this.modeEpoch;
			const status = await bridge.getStatus();
			if (bridge !== this.bridge) return;
			this.applyEngineStatus(status, { allowHandover: claimEpoch === this.claimEpoch, modeEpoch });
		} catch (err) {
			console.warn("Poll status error", err);
		} finally {
			this.statusInFlight = false;
		}
	}

	private applyDemoStatus(demo: DemoStatus) {
		const status = demoToEngineStatus(demo);
		const patch: Partial<AppState> = { status, masterOnline: demo.masterOnline, swarm: "buffering" };
		if (demo.currentFilter) patch.activeFilter = demo.currentFilter;
		if (isShuffleMode(demo.shuffleMode)) patch.shuffleMode = demo.shuffleMode;
		if (isLoopMode(demo.loopMode)) patch.loopMode = demo.loopMode;
		store.set(patch);

		if (!isMobileScreen && typeof demo.volume === "number" && !this.isInteractingVolume()) {
			if (Math.abs(this.audio.el.volume - demo.volume) > 0.02) this.applyVolume(demo.volume, false);
		}
		if (status.title || status.filename) this.setAmbientHue(status.title || status.filename);
		if (status.dbId && status.dbId !== this.drawerTorrentId && !this.drawerFetching) void this.loadDrawer();
		if (demo.masterOnline) this.maybeStartRemote();
	}

	private applyEngineStatus(status: EngineStatus, opts: ApplyOptions) {
		const bridge = this.bridge;
		if (!bridge) return;
		this.lastEngineStatus = status;

		void this.processEngineEvents(status.events);
		if ((status.candidateCount ?? 0) < LOW_CANDIDATES) void this.feedCandidates(false);

		const patch: Partial<AppState> = { status, swarm: status.peers > 0 ? "live" : "buffering" };
		if (this.modesInFlight === 0 && (opts.modeEpoch === undefined || opts.modeEpoch === this.modeEpoch)) {
			if (isShuffleMode(status.shuffleMode)) patch.shuffleMode = status.shuffleMode;
			if (isLoopMode(status.loopMode)) patch.loopMode = status.loopMode;
		}
		store.set(patch);

		// Exclusive playback: another device of this account claimed the engine.
		if (
			opts.allowHandover &&
			!this.claimInFlight &&
			this.wantPlaying &&
			status.activeDeviceId &&
			status.activeDeviceId !== myDeviceId
		) {
			this.pausePlayback(false);
			this.toast(
				status.activeDeviceName ? `Playback moved to ${status.activeDeviceName}` : "Playback active on another device",
				"info",
			);
		}

		this.rememberSlot(status);
		if (status.slotId && status.slotId !== this.lastSeenSlotId) {
			this.lastSeenSlotId = status.slotId;
			this.onNewSlot(status);
		}

		if (status.slotId && status.slotId !== this.loadedSlotId && status.slotId !== this.loadingSlotId) {
			const mine = !status.activeDeviceId || status.activeDeviceId === myDeviceId;
			if (this.wantPlaying && mine) void this.loadSlot(status.slotId, true);
			else if (!this.wantPlaying && bridge.kind === "local") void this.loadSlot(status.slotId, false);
		}

		void this.updateCover(status);
		if (status.dbId && status.dbId !== this.drawerTorrentId && !this.drawerFetching) void this.loadDrawer();
		this.updateMediaMetadata();

		if (bridge.kind === "slave") {
			const keep = [status.slotId, status.nextSlotId, this.loadedSlotId, this.loadingSlotId].filter(
				(id): id is number => typeof id === "number",
			);
			bridge.retainTracks(keep);
			if (this.wantPlaying && status.nextSlotId && status.nextTrackReady) bridge.prefetchTrack(status.nextSlotId);
		}
	}

	private onNewSlot(status: EngineStatus) {
		this.setAmbientHue(status.title || status.filename);
	}

	/** Slot metadata by id, so history can be written when a slot actually starts playing. */
	private rememberSlot(status: EngineStatus) {
		if (!status.slotId) return;
		this.slotMeta.delete(status.slotId);
		this.slotMeta.set(status.slotId, status);
		if (this.slotMeta.size > 12) {
			const oldest = this.slotMeta.keys().next().value;
			if (oldest !== undefined) this.slotMeta.delete(oldest);
		}
	}

	/** Records a track in history the first time it plays on this device. */
	private recordPlayedSlot() {
		const slotId = this.loadedSlotId;
		if (!slotId || slotId === this.historySlotId) return;
		this.historySlotId = slotId;
		if (this.skipNextHistoryRecord) {
			this.skipNextHistoryRecord = false;
			return;
		}
		const meta = this.slotMeta.get(slotId);
		if (!meta?.dbId || !meta.filename) return;
		vds.addHistory({
			torrent_id: meta.dbId,
			title: meta.title,
			filename: meta.filename,
			genre: meta.genre,
			year_start: meta.year_start,
			year_end: meta.year_end,
		})
			.then((res) => {
				if (res?.historyId) this.currentHistoryId = res.historyId;
				void this.loadHistory(true);
			})
			.catch(() => {});
	}

	private setAmbientHue(seed: string) {
		document.documentElement.style.setProperty("--ambient-hue", String(computeHueFromString(seed)));
	}

	private async processEngineEvents(events: EngineEvents | undefined) {
		const bridge = this.bridge;
		if (!events || !bridge || this.syncingEvents) return;
		const deadIds = Array.isArray(events.deadReleaseIds) ? events.deadReleaseIds : [];
		const discovered = Array.isArray(events.discoveredFiles) ? events.discoveredFiles : [];
		if (deadIds.length === 0 && discovered.length === 0) return;

		this.syncingEvents = true;
		try {
			for (const deadId of deadIds) await vds.setReleaseStatus(deadId, "dead").catch(() => {});
			for (const item of discovered) {
				if (item.torrentId && Array.isArray(item.files) && item.files.length > 0) {
					await vds.saveReleaseFiles(item.torrentId, item.files).catch(() => {});
				}
			}
			await bridge
				.ack({ deadReleaseIds: deadIds, discoveredTorrentIds: discovered.map((d) => d.torrentId) })
				.catch(() => {});
			if (deadIds.length > 0) void this.loadReleaseCounts();
		} finally {
			this.syncingEvents = false;
		}
	}

	private async feedCandidates(replace: boolean) {
		const bridge = this.bridge;
		if (!bridge || this.feeding) return;
		this.feeding = true;
		try {
			if (replace) this.recentCandidateIds = [];
			const pick = await vds.pickCatalog({ limit: 10, excludeIds: this.recentCandidateIds.slice(-35) });
			if (pick.currentFilter) store.set({ activeFilter: pick.currentFilter });
			const releases = pick.releases || [];
			for (const release of releases) {
				if (release.id && !this.recentCandidateIds.includes(release.id)) this.recentCandidateIds.push(release.id);
			}
			if (this.recentCandidateIds.length > 80) this.recentCandidateIds = this.recentCandidateIds.slice(-50);
			if (releases.length > 0 || replace) {
				const { shuffleMode, loopMode } = store.get();
				await bridge.enqueueCandidates({ releases: releases.map(toReleaseRef), replace, shuffleMode, loopMode });
			}
		} catch (err) {
			console.warn("Candidate feed error:", errorMessage(err));
		} finally {
			this.feeding = false;
		}
	}

	private startPolling() {
		this.stopPolling();
		if (document.hidden || this.mode !== "local") return;
		this.pollTimer = setInterval(() => {
			if (!document.hidden) void this.refreshStatus();
		}, POLL_INTERVAL_MS);
	}

	private stopPolling() {
		if (this.pollTimer) clearInterval(this.pollTimer);
		this.pollTimer = null;
	}

	private async updateCover(status: EngineStatus) {
		const bridge = this.bridge;
		if (!bridge || !status.slotId) return;
		const key = `${bridge.kind}:${status.slotId}`;
		if (this.coverKey === key) return;
		this.coverKey = key;
		const url = await bridge.resolveCoverUrl(status).catch(() => null);
		if (this.coverKey !== key) return;
		store.set({ coverUrl: url });
		this.updateMediaMetadata();
	}

	private updateMediaMetadata() {
		const { status, coverUrl } = store.get();
		if (!status || !this.bridge || !status.slotId) return;
		const artistRaw = status.trackArtist && status.trackArtist !== "—" ? status.trackArtist : "";
		const releaseRaw = status.releaseTitle && status.releaseTitle !== "—" ? status.releaseTitle : "";
		const years = formatYearRange(status.year_start, status.year_end, status.year ? String(status.year) : "Various");
		this.audio.setMetadata({
			title: status.trackTitle || status.filename || status.title || "Torrent Radio",
			artist: artistRaw || releaseRaw || status.title || "Electronic Radio",
			album: releaseRaw || status.title || (status.genre ? `${status.genre} (${years})` : "Torrent Radio"),
			artworkUrl: coverUrl,
		});
	}

	// ==================== Playback ====================

	requirePlayback(): boolean {
		if (this.bridge) return true;
		store.set({ desktopPromptOpen: true });
		return false;
	}

	private async loadSlot(slotId: number, autoplay: boolean) {
		const bridge = this.bridge;
		if (!bridge) return;
		const token = ++this.loadToken;
		this.loadingSlotId = slotId;
		store.set({ loadingSlotId: slotId });
		if (autoplay) this.audio.holdSession();

		let url: string;
		try {
			url = await bridge.resolveTrackUrl(slotId);
		} catch (err) {
			if (token !== this.loadToken) return;
			this.loadingSlotId = null;
			store.set({ loadingSlotId: null });
			console.warn("Track load failed:", err);
			if (this.wantPlaying) {
				this.toast(bridge.kind === "slave" ? "Failed to receive the track from your desktop" : "Failed to load track", "error");
				store.set({ playLabel: null });
				if (this.audio.el.paused) this.pausePlayback(false);
			}
			return;
		}
		if (token !== this.loadToken || bridge !== this.bridge) return;
		this.loadingSlotId = null;
		this.loadedSlotId = slotId;
		store.set({ loadingSlotId: null });
		this.audio.load(url);
		this.syncTime();

		if (!this.wantPlaying) {
			this.audio.transitioning = false;
			return;
		}
		try {
			await this.audio.play();
		} catch (err) {
			const name = (err as DOMException).name;
			if (name === "AbortError") return;
			console.warn("Playback start error:", err);
			this.audio.transitioning = false;
			if (name === "NotAllowedError") {
				this.pausePlayback(false);
				this.toast("Press play to start audio", "info");
			}
		}
	}

	togglePlay(force?: boolean) {
		if (!this.requirePlayback()) return;
		const shouldPlay = force ?? !this.wantPlaying;
		if (shouldPlay) void this.startPlayback();
		else this.pausePlayback(true);
	}

	private async startPlayback() {
		this.wantPlaying = true;
		store.set({ isPlaying: true });
		const status = this.lastEngineStatus;
		const claim = status?.activeDeviceId === myDeviceId ? Promise.resolve() : this.claimPlayback();

		if (!status?.slotId) {
			// Nothing is ready yet: playback starts as soon as the engine reports a track.
			store.set({ playLabel: "Connecting to BitTorrent swarm..." });
			await this.feedCandidates(false);
			await claim;
			await this.refreshStatus();
			return;
		}
		this.audio.setPlaybackState(true);
		if (this.loadedSlotId !== status.slotId) {
			if (this.loadingSlotId !== status.slotId) void this.loadSlot(status.slotId, true);
			else this.audio.holdSession();
			return;
		}
		try {
			await this.audio.play();
			this.startProgressReporting();
			this.reportProgress({ isPlaying: true, deviceId: myDeviceId });
		} catch (err) {
			console.warn("Audio play error", err);
		}
	}

	private pausePlayback(report: boolean) {
		this.wantPlaying = false;
		this.audio.pause();
		this.audio.setPlaybackState(false);
		store.set({ isPlaying: false, playLabel: null });
		this.stopProgressReporting();
		if (report) this.reportProgress({ isPlaying: false, deviceId: myDeviceId });
	}

	private async claimPlayback() {
		const bridge = this.bridge;
		if (!bridge) return;
		this.claimInFlight = true;
		try {
			const status = await bridge.claim({ deviceId: myDeviceId, deviceName: myDeviceName });
			this.claimEpoch++;
			if (bridge === this.bridge) this.applyEngineStatus(status, { allowHandover: false });
		} catch (err) {
			console.warn("Playback claim failed:", errorMessage(err));
		} finally {
			this.claimInFlight = false;
		}
	}

	private async onEnded() {
		if (store.get().loopMode === "track") {
			this.audio.el.currentTime = 0;
			try {
				await this.audio.play();
				this.reportProgress({ isPlaying: true, position: 0 });
				return;
			} catch (err) {
				console.warn("Loop track replay error", err);
			}
		}
		if (!this.bridge) {
			this.pausePlayback(true);
			return;
		}
		this.wantPlaying = true;
		store.set({ isPlaying: true });
		await this.advance("Loading Next...");
	}

	/**
	 * Moves to the next track. When the engine already has it prefetched the
	 * audio switches immediately and the engine is told afterwards.
	 */
	private async advance(label: string) {
		const bridge = this.bridge;
		if (!bridge || this.advancing) return;
		this.advancing = true;
		if (this.wantPlaying) this.audio.holdSession();
		store.set({ playLabel: label, swarm: "buffering" });
		try {
			const provisional = this.lastEngineStatus ? promoteNext(this.lastEngineStatus) : null;
			if (provisional) {
				this.applyEngineStatus(provisional, { allowHandover: false });
			} else {
				await this.feedCandidates(false);
			}
			const status = await bridge.skip();
			if (bridge !== this.bridge) return;
			this.applyEngineStatus(status, { allowHandover: false });
			if (!status.slotId) throw new Error(status.lastError || "No playable track found");
		} catch (err) {
			console.error("Skip error", err);
			this.toast("Failed to switch track", "error");
			store.set({ playLabel: null });
			if (this.audio.el.paused) this.audio.releaseSession();
		} finally {
			this.advancing = false;
		}
	}

	async skip() {
		if (!this.requirePlayback()) return;
		await this.advance("Loading Next...");
	}

	/** Replaces the engine queue (dropping its prefetched track) and moves on. */
	private async skipAfterQueueChange(label: string) {
		const bridge = this.bridge;
		if (!bridge) return;
		if (this.wantPlaying) this.audio.holdSession();
		store.set({ playLabel: label, swarm: "buffering" });
		await this.feedCandidates(true);
		const status = await bridge.skip();
		if (bridge === this.bridge) this.applyEngineStatus(status, { allowHandover: false });
		if (!status.slotId) store.set({ playLabel: null });
	}

	async banCurrent() {
		const status = store.get().status;
		const ok = await this.confirm({
			title: "Ban Release?",
			message: `Permanently exclude "${status?.title || "this release"}" from radio playback? You can unban it anytime in Library.`,
			confirmLabel: "Ban Release",
			danger: true,
		});
		if (!ok) return;
		try {
			if (status?.dbId) {
				await vds.setReleaseStatus(status.dbId, "banned");
				this.toast("Release banned from rotation", "success");
				void this.loadReleaseCounts();
			}
			if (!this.bridge) {
				await this.refreshStatus();
				return;
			}
			await this.skipAfterQueueChange("Banning & Skipping...");
		} catch (err) {
			console.error("Ban error", err);
			this.toast("Failed to switch track", "error");
			store.set({ playLabel: null });
		}
	}

	async previous() {
		if (!this.requirePlayback()) return;
		const bridge = this.bridge;
		if (!bridge) return;
		const status = this.lastEngineStatus;
		try {
			if (store.get().shuffleMode === "sequential" && status?.dbId && status.filename) {
				const { files } = await bridge.getCurrentFiles();
				const idx = files.findIndex((f) => f.name === status.filename);
				const prevFile = idx > 0 ? files[idx - 1] : undefined;
				if (prevFile) {
					await this.playSpecificTrack(status.dbId, prevFile.name);
					return;
				}
			}

			let prev;
			try {
				prev = await vds.getPrevHistory(this.currentHistoryId);
			} catch (err) {
				this.toast(err instanceof ApiError ? err.message : "No previous track available", "error");
				return;
			}
			if (!prev?.release?.magnet) {
				this.toast("No previous track available", "error");
				return;
			}

			this.currentHistoryId = prev.historyId;
			this.skipNextHistoryRecord = true;
			this.wantPlaying = true;
			store.set({ isPlaying: true, playLabel: "Loading previous track...", swarm: "buffering" });
			this.audio.holdSession();
			void this.claimPlayback();
			try {
				const next = await bridge.play({ release: toReleaseRef(prev.release), filename: prev.filename });
				if (bridge === this.bridge) this.applyEngineStatus(next, { allowHandover: false });
			} catch (err) {
				this.skipNextHistoryRecord = false;
				throw err;
			}
		} catch (err) {
			console.error("Prev track error", err);
			this.toast("Failed to load previous track", "error");
			store.set({ playLabel: null });
			if (this.audio.el.paused) this.audio.releaseSession();
		}
	}

	async playSpecificTrack(torrentId: number, filename: string | null = null) {
		if (!this.requirePlayback()) return;
		const bridge = this.bridge;
		if (!bridge) return;
		try {
			this.wantPlaying = true;
			store.set({ isPlaying: true, playLabel: "Loading selected track...", swarm: "buffering" });
			this.audio.setPlaybackState(true);
			this.audio.holdSession();
			void this.claimPlayback();
			const release = await vds.getRelease(torrentId);
			const status = await bridge.play({ release: toReleaseRef(release), filename });
			if (bridge === this.bridge) this.applyEngineStatus(status, { allowHandover: false });
		} catch (err) {
			console.error("Play specific track error", err);
			this.toast("Failed to load selected track", "error");
			store.set({ playLabel: null });
			if (this.audio.el.paused) this.audio.releaseSession();
		}
	}

	seekTo(time: number, report = false) {
		const duration = this.audio.duration;
		if (!duration) return;
		this.audio.el.currentTime = Math.max(0, Math.min(duration, time));
		this.syncTime();
		if (report) this.reportProgress();
	}

	seekBy(delta: number) {
		this.seekTo((this.audio.el.currentTime || 0) + delta);
	}

	/** Called after a scrub gesture ends. */
	commitSeek() {
		this.reportProgress();
	}

	cycleShuffle() {
		const current = store.get().shuffleMode;
		const next = SHUFFLE_MODES[(SHUFFLE_MODES.indexOf(current) + 1) % SHUFFLE_MODES.length] as ShuffleMode;
		store.set({ shuffleMode: next });
		const labels: Record<ShuffleMode, string> = {
			radio: "Shuffle: Radio (Random track per release)",
			release_shuffle: "Shuffle: Release (Shuffling tracks inside release)",
			sequential: "Shuffle: Off (Playing releases sequentially in order)",
		};
		this.toast(labels[next], "info");
		void this.pushModes({ shuffleMode: next });
	}

	cycleLoop() {
		const current = store.get().loopMode;
		const next = LOOP_MODES[(LOOP_MODES.indexOf(current) + 1) % LOOP_MODES.length] as LoopMode;
		store.set({ loopMode: next });
		const labels: Record<LoopMode, string> = {
			off: "Loop: Off",
			release: "Loop: Release (Repeats entire album)",
			track: "Loop: Current Track",
		};
		this.toast(labels[next], "info");
		void this.pushModes({ loopMode: next });
	}

	private async pushModes(modes: { shuffleMode?: ShuffleMode; loopMode?: LoopMode }) {
		this.modeEpoch++;
		vds.reportPlayback(modes).catch(() => {});
		const bridge = this.bridge;
		if (!bridge) return;
		this.modesInFlight++;
		try {
			const status = await bridge.setModes(modes);
			this.modesInFlight--;
			if (bridge === this.bridge) this.applyEngineStatus(status, { allowHandover: false });
		} catch {
			this.modesInFlight--;
		}
	}

	setVolume(value: number) {
		this.applyVolume(value, true);
	}

	toggleMute() {
		const volume = store.get().volume;
		if (volume > 0) {
			this.lastVolume = volume;
			this.applyVolume(0, true);
		} else {
			this.applyVolume(this.lastVolume || 0.9, true);
		}
	}

	private applyVolume(value: number, report: boolean) {
		if (isMobileScreen) {
			this.audio.el.volume = 1;
			return;
		}
		const volume = Math.max(0, Math.min(1, Number(value) || 0));
		this.audio.el.volume = volume;
		if (volume > 0) this.lastVolume = volume;
		store.set({ volume });
		if (!report) return;
		if (this.volumeTimer) clearTimeout(this.volumeTimer);
		this.volumeTimer = setTimeout(() => {
			vds.reportPlayback({ volume }).catch((err) => console.warn("Volume sync error", err));
		}, 300);
	}

	private isInteractingVolume(): boolean {
		const active = document.activeElement;
		return active instanceof HTMLInputElement && active.type === "range";
	}

	private syncTime() {
		const el = this.audio.el;
		store.set({
			currentTime: el.currentTime || 0,
			duration: this.audio.duration,
			bufferedFrac: this.audio.bufferedFraction(),
		});
		this.audio.updatePositionState();
	}

	private reportProgress(extra: { isPlaying?: boolean; position?: number; deviceId?: string } = {}) {
		const hasExtra = Object.keys(extra).length > 0;
		const duration = this.audio.duration;
		if (!hasExtra && !duration) return;
		const position = Number.isFinite(this.audio.el.currentTime) ? this.audio.el.currentTime : 0;
		vds.reportPlayback({ position, duration, isPlaying: !this.audio.el.paused, deviceId: myDeviceId, ...extra }).catch(
			() => {},
		);
	}

	private startProgressReporting() {
		this.stopProgressReporting();
		this.progressTimer = setInterval(() => {
			if (this.wantPlaying && !this.audio.el.paused && !document.hidden) this.reportProgress();
		}, PROGRESS_REPORT_MS);
	}

	private stopProgressReporting() {
		if (this.progressTimer) clearInterval(this.progressTimer);
		this.progressTimer = null;
	}

	private bindAudioEvents() {
		const el = this.audio.el;
		const sync = () => this.syncTime();
		el.addEventListener("timeupdate", sync);
		el.addEventListener("progress", sync);
		el.addEventListener("durationchange", sync);
		el.addEventListener("loadedmetadata", sync);
		el.addEventListener("waiting", () => {
			if (this.wantPlaying) store.set({ swarm: "buffering", playLabel: "Buffering..." });
		});
		el.addEventListener("playing", () => {
			this.wantPlaying = true;
			store.set({ swarm: "live", playLabel: null, isPlaying: true });
			this.recordPlayedSlot();
			this.audio.setPlaybackState(true);
			this.startProgressReporting();
			this.reportProgress({ isPlaying: true });
		});
		el.addEventListener("pause", () => {
			if (this.audio.transitioning || this.advancing) return;
			if (el.ended || (el.duration && el.currentTime >= el.duration - 0.5)) return;
			if (!this.wantPlaying) return;
			// Paused by the browser or OS (e.g. headphones unplugged).
			this.pausePlayback(true);
		});
		el.addEventListener("ended", () => void this.onEnded());
		el.addEventListener("error", () => {
			if (!el.getAttribute("src")) return;
			console.warn("Audio element error", el.error);
			this.audio.transitioning = false;
			if (this.wantPlaying) {
				store.set({ swarm: "danger", playLabel: null });
				this.toast("Playback error — skipping to the next track", "error");
				void this.advance("Loading Next...");
			}
		});
	}

	private setupMediaSession() {
		if (!("mediaSession" in navigator)) return;
		const session = navigator.mediaSession;
		const handle = (action: MediaSessionAction, handler: MediaSessionActionHandler) => {
			try {
				session.setActionHandler(action, handler);
			} catch {}
		};
		handle("play", () => this.togglePlay(true));
		handle("pause", () => this.togglePlay(false));
		handle("previoustrack", () => void this.previous());
		handle("nexttrack", () => void this.skip());
		handle("seekto", (details) => {
			if (details.seekTime !== undefined) this.seekTo(details.seekTime, true);
		});
		handle("seekforward", (details) => this.seekBy(details.seekOffset || 15));
		handle("seekbackward", (details) => this.seekBy(-(details.seekOffset || 15)));
	}

	private bindGlobalEvents() {
		document.addEventListener("visibilitychange", () => {
			if (document.hidden) {
				this.stopPolling();
				this.stopProgressReporting();
			} else {
				void this.refreshStatus();
				this.startPolling();
				if (this.wantPlaying && !this.audio.el.paused) this.startProgressReporting();
			}
			this.syncEngineStatsPolling();
		});

		window.addEventListener("keydown", (e) => {
			const tag = (document.activeElement as HTMLElement | null)?.tagName;
			if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
			if (e.ctrlKey || e.metaKey || e.altKey) return;
			const duration = this.audio.duration;
			switch (true) {
				case e.code === "Space":
					e.preventDefault();
					this.togglePlay();
					break;
				case e.code === "ArrowRight" && e.shiftKey:
					e.preventDefault();
					void this.skip();
					break;
				case e.code === "ArrowLeft" && e.shiftKey:
					e.preventDefault();
					void this.previous();
					break;
				case e.code === "ArrowRight" && duration > 0:
					this.seekBy(10);
					break;
				case e.code === "ArrowLeft" && duration > 0:
					this.seekBy(-10);
					break;
				case e.code === "ArrowUp":
					e.preventDefault();
					this.setVolume(Math.min(1, (store.get().volume || 0.9) + 0.05));
					break;
				case e.code === "ArrowDown":
					e.preventDefault();
					this.setVolume(Math.max(0, (store.get().volume || 0.9) - 0.05));
					break;
				default: {
					const key = e.key.toLowerCase();
					if (key === "m") this.toggleMute();
					else if (key === "s") this.cycleShuffle();
					else if (key === "r") this.cycleLoop();
					else if (key === "f") void this.toggleFavoriteCurrentTrack();
					else if (key === "a") void this.toggleFavoriteCurrentRelease();
					else if (key === "b") void this.banCurrent();
					else if (key === "t") {
						document.getElementById("currentReleaseDrawer")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
					} else if (key === "g") this.switchTab("tabConstructor");
				}
			}
		});
	}

	// ==================== Navigation ====================

	switchTab(tab: TabId) {
		store.set({ activeTab: tab });
		if (tab === "tabHistory") void this.loadHistory(true);
		else if (tab === "tabFavorites") void this.loadFavorites();
		else if (tab === "tabReleases") void this.loadReleases(true);
		this.syncEngineStatsPolling();
	}

	openDesktopPrompt() {
		store.set({ desktopPromptOpen: true });
	}

	closeDesktopPrompt() {
		store.set({ desktopPromptOpen: false });
	}

	// ==================== Current release drawer ====================

	private async loadDrawer() {
		if (this.drawerFetching) return;
		const status = store.get().status;
		const torrentId = status?.dbId ?? null;
		const drawer = store.get().drawer;
		if (drawer.kind !== "ready" || drawer.torrentId !== torrentId) store.set({ drawer: { kind: "loading", torrentId } });
		this.drawerFetching = true;
		try {
			const bridge = this.bridge;
			if (bridge) {
				const data = await bridge.getCurrentFiles();
				this.drawerTorrentId = data.id ?? torrentId;
				store.set({
					drawer:
						data.files && data.files.length > 0
							? { kind: "ready", torrentId: data.id, title: data.title, magnet: data.magnet, files: data.files }
							: { kind: "empty", torrentId: data.id, magnet: data.magnet },
				});
			} else if (torrentId) {
				this.drawerTorrentId = torrentId;
				const data = await vds.getReleaseFiles(torrentId);
				store.set({
					drawer:
						data.cached && data.files && data.files.length > 0
							? { kind: "ready", torrentId, title: data.title, magnet: data.magnet, files: data.files }
							: { kind: "desktop-required", torrentId },
				});
			} else {
				store.set({ drawer: { kind: "idle" } });
			}
		} catch (err) {
			console.error("Current files error", err);
			if (store.get().drawer.kind !== "ready") store.set({ drawer: { kind: "error", torrentId } });
		} finally {
			this.drawerFetching = false;
		}
	}

	// ==================== Favorites ====================

	async loadFavorites() {
		try {
			const data = await vds.getFavorites();
			store.set({ favorites: data.favorites || [], favoritesLoaded: true, favoritesError: false });
		} catch (err) {
			console.error("Favorites load error", err);
			store.set({ favoritesLoaded: true, favoritesError: true });
		}
	}

	setFavFilter(filter: "track" | "release") {
		store.set({ favFilter: filter });
	}

	private patchFavoriteTrack(
		title: string,
		filename: string,
		torrentId: number | null,
		isFav: boolean,
		meta?: { genre: string | null; year_start: number | null; year_end: number | null },
	) {
		store.set((s) => {
			const others = s.favorites.filter(
				(f) => !(f.type === "track" && f.filename === filename && (!title || f.title === title || f.release_title === title)),
			);
			if (!isFav) return { favorites: others };
			const item: FavoriteItem = {
				id: -Date.now(),
				user_id: 0,
				type: "track",
				torrent_id: torrentId,
				title,
				release_title: title,
				filename,
				genre: meta?.genre ?? null,
				year_start: meta?.year_start ?? null,
				year_end: meta?.year_end ?? null,
				created_at: Date.now(),
			};
			return { favorites: [item, ...others] };
		});
	}

	private patchFavoriteRelease(torrentId: number, title: string, isFav: boolean) {
		store.set((s) => {
			const others = s.favorites.filter((f) => !(f.type === "release" && Number(f.torrent_id) === torrentId));
			if (!isFav) return { favorites: others };
			const item: FavoriteItem = {
				id: -Date.now(),
				user_id: 0,
				type: "release",
				torrent_id: torrentId,
				title,
				filename: null,
				genre: null,
				year_start: null,
				year_end: null,
				created_at: Date.now(),
			};
			return { favorites: [item, ...others] };
		});
	}

	async toggleFavoriteCurrentTrack() {
		const status = store.get().status;
		if (!status?.filename) return;
		try {
			const res = await vds.toggleTrackFavorite({
				title: status.title,
				filename: status.filename,
				genre: status.genre,
				year_start: status.year_start,
				year_end: status.year_end,
				torrent_id: status.dbId,
			});
			const isFav = res.isFavorite === 1;
			this.patchFavoriteTrack(status.title, status.filename, status.dbId, isFav, status);
			this.toast(isFav ? "Added song to Favorites" : "Removed song from Favorites", "success");
			void this.loadFavorites();
		} catch (err) {
			console.error("Fav song error", err);
		}
	}

	async toggleFavoriteCurrentRelease() {
		const status = store.get().status;
		if (!status?.dbId) return;
		try {
			const res = await vds.toggleReleaseFavorite(status.dbId);
			const isFav = res.isFavorite === 1;
			this.patchFavoriteRelease(status.dbId, status.title, isFav);
			this.toast(isFav ? "Added release to Favorites" : "Removed release from Favorites", "success");
			void this.loadReleaseCounts();
			void this.loadFavorites();
		} catch (err) {
			console.error("Fav release error", err);
		}
	}

	async toggleTrackFavorite(file: AudioFileEntry, releaseId: number | null, releaseTitle: string) {
		try {
			const res = await vds.toggleTrackFavorite({ title: releaseTitle, filename: file.name, torrent_id: releaseId });
			const isFav = Boolean(res.isFavorite);
			this.patchFavoriteTrack(releaseTitle, file.name, releaseId, isFav);
			this.toast(isFav ? "Added to Liked Songs" : "Removed from Liked Songs", "success");
			void this.loadFavorites();
		} catch {
			this.toast("Failed to update track favorite", "error");
		}
	}

	async removeFavorite(item: FavoriteItem) {
		try {
			if (item.type === "track") {
				await vds.toggleTrackFavorite({ title: item.title, filename: item.filename ?? "", torrent_id: item.torrent_id });
			} else if (item.torrent_id) {
				await vds.toggleReleaseFavorite(item.torrent_id);
				void this.loadReleaseCounts();
			}
			store.set((s) => ({ favorites: s.favorites.filter((f) => f !== item) }));
			this.toast("Removed from Favorites");
			void this.loadFavorites();
		} catch (err) {
			this.toast(`Failed to update favorites: ${errorMessage(err)}`, "error");
		}
	}

	// ==================== History ====================

	async loadHistory(reset = false) {
		const history = store.get().history;
		if (history.isLoading && !reset) return;
		const seq = ++this.historySeq;
		const page = reset ? 1 : history.page;
		store.set({ history: { ...history, page, isLoading: true } });
		try {
			const data = await vds.getHistory(page, history.limit);
			if (seq !== this.historySeq) return;
			const current = store.get().history;
			store.set({
				history: {
					...current,
					items: page === 1 ? data.history || [] : [...current.items, ...(data.history || [])],
					totalPages: data.totalPages || 1,
					total: data.total ?? data.history.length,
					isLoading: false,
					loaded: true,
					error: false,
				},
			});
		} catch (err) {
			console.error("History load error", err);
			if (seq !== this.historySeq) return;
			store.set({ history: { ...store.get().history, isLoading: false, loaded: true, error: page === 1 } });
		}
	}

	loadMoreHistory() {
		const history = store.get().history;
		if (history.isLoading || history.page >= history.totalPages) return;
		store.set({ history: { ...history, page: history.page + 1 } });
		void this.loadHistory(false);
	}

	// ==================== Library ====================

	async loadReleaseCounts() {
		try {
			store.set({ releaseCounts: await vds.getReleaseCounts() });
		} catch (err) {
			console.error("Count load error", err);
		}
	}

	async loadReleases(reset = false) {
		const library = store.get().library;
		if (library.isLoading && !reset) return;
		const seq = ++this.librarySeq;
		const page = reset ? 1 : library.page;
		store.set({ library: { ...library, page, isLoading: true, items: reset ? [] : library.items } });
		const [sortBy = "title", order = "asc"] = library.sort.split(":");
		try {
			const data = await vds.getReleases({
				page,
				limit: library.limit,
				status: library.status,
				search: library.search.trim(),
				sortBy,
				order,
			});
			if (seq !== this.librarySeq) return;
			const current = store.get().library;
			store.set({
				library: {
					...current,
					items: page === 1 ? data.releases : [...current.items, ...data.releases],
					totalPages: data.totalPages || 1,
					isLoading: false,
					loaded: true,
				},
			});
		} catch (err) {
			console.error("Releases load error", err);
			if (seq === this.librarySeq) store.set({ library: { ...store.get().library, isLoading: false, loaded: true } });
		}
	}

	loadMoreReleases() {
		const library = store.get().library;
		if (library.isLoading || library.page >= library.totalPages) return;
		store.set({ library: { ...library, page: library.page + 1 } });
		void this.loadReleases(false);
	}

	setLibraryStatus(status: LibraryState["status"]) {
		store.set({ library: { ...store.get().library, status } });
		void this.loadReleases(true);
	}

	setLibrarySearch(search: string) {
		store.set({ library: { ...store.get().library, search } });
		if (this.searchTimer) clearTimeout(this.searchTimer);
		this.searchTimer = setTimeout(() => void this.loadReleases(true), 250);
	}

	setLibrarySort(sort: string) {
		store.set({ library: { ...store.get().library, sort } });
		void this.loadReleases(true);
	}

	goToRelease(title: string) {
		store.set({ library: { ...store.get().library, search: (title || "").slice(0, 25) } });
		this.switchTab("tabReleases");
	}

	async updateReleaseStatus(release: ReleaseItem, status: ReleaseStatus, label: string) {
		try {
			await vds.setReleaseStatus(release.id, status);
			this.toast(label, "success");
			void this.loadReleaseCounts();
			void this.loadReleases(true);
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	async toggleLibraryReleaseFavorite(release: ReleaseItem) {
		try {
			const res = await vds.toggleReleaseFavorite(release.id);
			const isFav = res.isFavorite === 1;
			store.set((s) => ({
				library: {
					...s.library,
					items: s.library.items.map((r) => (r.id === release.id ? { ...r, is_favorite: isFav ? 1 : 0 } : r)),
				},
			}));
			this.patchFavoriteRelease(release.id, release.title, isFav);
			void this.loadReleaseCounts();
			void this.loadFavorites();
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	/** Tracklist for a library card: VDS cache first, then a live inspection by the engine. */
	async fetchReleaseFiles(release: ReleaseItem): Promise<ReleaseFilesResult> {
		let data = await vds.getReleaseFiles(release.id);
		let files = data.files || [];
		const bridge = this.bridge;
		if ((!data.cached || files.length === 0) && bridge) {
			data = await bridge.inspect(toReleaseRef(release));
			files = data.files || [];
			if (files.length > 0) vds.saveReleaseFiles(release.id, files).catch(() => {});
		} else if (!data.cached && files.length === 0) {
			return { kind: "desktop-required" };
		}
		return files.length > 0 ? { kind: "files", files } : { kind: "empty" };
	}

	// ==================== Radio tuner ====================

	private setTuner(tuner: ConstructorFilter) {
		store.set({ tuner });
		this.scheduleTunerPreview();
	}

	addTunerGroup() {
		const tuner = store.get().tuner;
		this.setTuner({ ...tuner, groups: [...tuner.groups, { operator: "OR", genres: [] }] });
	}

	removeTunerGroup(index: number) {
		const tuner = store.get().tuner;
		this.setTuner({ ...tuner, groups: tuner.groups.filter((_, i) => i !== index) });
	}

	setTunerGroupOperator(index: number, operator: "AND" | "OR") {
		const tuner = store.get().tuner;
		this.setTuner({ ...tuner, groups: tuner.groups.map((g, i) => (i === index ? { ...g, operator } : g)) });
	}

	addTunerGenre(index: number, genre: string) {
		const tuner = store.get().tuner;
		const group = tuner.groups[index];
		if (!genre || !group || group.genres.includes(genre)) return;
		this.setTuner({
			...tuner,
			groups: tuner.groups.map((g, i) => (i === index ? { ...g, genres: [...g.genres, genre] } : g)),
		});
	}

	removeTunerGenre(index: number, genreIndex: number) {
		const tuner = store.get().tuner;
		this.setTuner({
			...tuner,
			groups: tuner.groups.map((g, i) => (i === index ? { ...g, genres: g.genres.filter((_, j) => j !== genreIndex) } : g)),
		});
	}

	setTunerConjunction(conjunction: "AND" | "OR") {
		this.setTuner({ ...store.get().tuner, conjunction });
	}

	setTunerYear(which: "from" | "to", raw: string) {
		const parsed = raw ? parseInt(raw, 10) : NaN;
		const value = Number.isFinite(parsed) ? parsed : null;
		const tuner = store.get().tuner;
		this.setTuner(which === "from" ? { ...tuner, yearFrom: value } : { ...tuner, yearTo: value });
	}

	clearTunerYears() {
		this.setTuner({ ...store.get().tuner, yearFrom: null, yearTo: null });
	}

	resetTuner() {
		this.setTuner(emptyTuner());
	}

	private scheduleTunerPreview() {
		if (this.tunerTimer) clearTimeout(this.tunerTimer);
		this.tunerTimer = setTimeout(async () => {
			const tuner = store.get().tuner;
			try {
				const { count } = await vds.countFilter(tuner);
				if (store.get().tuner === tuner) store.set({ tunerCount: count ?? 0 });
			} catch (err) {
				console.error("Preview error", err);
			}
		}, 150);
	}

	async applyTuner() {
		const tuner = store.get().tuner;
		store.set({ tunerApplying: true });
		try {
			await vds.saveFilterSettings(tuner);
			const res = await vds.applyFilter(tuner);
			if (res.currentFilter) store.set({ activeFilter: res.currentFilter });
			if (this.bridge) {
				await this.skipAfterQueueChange("Loading Next...").catch((err) => console.warn("Retune skip failed", err));
			} else {
				await this.refreshStatus();
			}
			this.toast("Radio station filter applied", "success");
			this.switchTab("tabPlayer");
		} catch (err) {
			console.error("Apply constructor error", err);
			this.toast("Failed to apply filter", "error");
		} finally {
			store.set({ tunerApplying: false });
		}
	}

	// ==================== Engine tab (desktop) ====================

	private syncEngineStatsPolling() {
		const shouldPoll = store.get().activeTab === "tabEngine" && this.mode === "local" && !document.hidden;
		if (shouldPoll && !this.engineStatsTimer) {
			void this.refreshEngineStats();
			this.engineStatsTimer = setInterval(() => void this.refreshEngineStats(), ENGINE_STATS_INTERVAL_MS);
		} else if (!shouldPoll && this.engineStatsTimer) {
			clearInterval(this.engineStatsTimer);
			this.engineStatsTimer = null;
		}
	}

	async refreshEngineStats() {
		const local = this.local;
		if (!local) return;
		try {
			store.set({ engineStats: await local.getEngineStats(), engineStatsError: null });
		} catch (err) {
			store.set({ engineStatsError: errorMessage(err) });
		}
	}

	private patchEngineStats(partial: Partial<EngineStatsPayload>) {
		const current = store.get().engineStats;
		if (current) store.set({ engineStats: { ...current, ...partial } });
	}

	get webrtcAvailable(): boolean {
		return Boolean(this.local?.health.webrtcAvailable);
	}

	async setSeedingConfig(config: SeedingConfig) {
		const local = this.local;
		if (!local) return;
		try {
			this.patchEngineStats({ seeding: await local.setSeeding(config) });
			this.toast("Seeding settings saved", "success");
		} catch (err) {
			this.toast(`Failed to save seeding settings: ${errorMessage(err)}`, "error");
		}
	}

	async clearSeedCache() {
		const local = this.local;
		if (!local) return;
		const ok = await this.confirm({
			title: "Clear Seeding Cache?",
			message: "Stops seeding every cached release and frees its memory. The current and next tracks are kept.",
			confirmLabel: "Clear Cache",
			danger: true,
		});
		if (!ok) return;
		try {
			this.patchEngineStats({ seeding: await local.clearSeedCache() });
			this.toast("Seeding cache cleared", "success");
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	async removeCachedTorrent(infoHash: string) {
		const local = this.local;
		if (!local) return;
		try {
			this.patchEngineStats({ seeding: await local.removeCachedTorrent(infoHash) });
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	async kickSlave(peerId: string, deviceName: string) {
		const local = this.local;
		if (!local) return;
		const ok = await this.confirm({
			title: "Disconnect Device?",
			message: `Stop streaming to ${deviceName}? It can reconnect from its own Engine tab.`,
			confirmLabel: "Disconnect",
			danger: true,
		});
		if (!ok) return;
		try {
			this.patchEngineStats({ master: await local.kickSlave(peerId) });
			this.toast(`${deviceName} disconnected`, "success");
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	async reclaimMaster() {
		const local = this.local;
		if (!local) return;
		try {
			await this.syncMasterSession();
			this.patchEngineStats({ master: await local.reclaimMaster() });
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	// ==================== Shell & utilities ====================

	/** Desktop WebView: hand links (magnets, downloads) to the OS. Returns true when handled. */
	openExternal(url: string, event?: Event): boolean {
		const local = this.local;
		if (!local?.embedded) return false;
		event?.preventDefault();
		local
			.openExternal(url)
			.then((res) => {
				if (!res.ok) {
					this.toast(url.startsWith("magnet:") ? "No torrent client is registered for magnet links" : "Could not open the link", "error");
				}
			})
			.catch((err) => this.toast(`Could not open link: ${errorMessage(err)}`, "error"));
		return true;
	}

	async copyMagnet(magnet: string | null | undefined): Promise<boolean> {
		if (!magnet) {
			this.toast("Magnet link unavailable for this release.", "error");
			return false;
		}
		await copyText(magnet);
		this.toast("Magnet link copied to clipboard", "success");
		return true;
	}

	async copyTrackName(name: string) {
		await copyText(name);
		this.toast("Copied track name to clipboard", "success");
	}

	toast(message: string, type: ToastType = "info") {
		const id = ++this.toastSeq;
		store.set((s) => ({ toasts: [...s.toasts, { id, message, type, leaving: false }] }));
		setTimeout(() => {
			store.set((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) }));
			setTimeout(() => store.set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), 220);
		}, TOAST_MS);
	}

	confirm(opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }): Promise<boolean> {
		return new Promise((resolve) => {
			store.get().confirm?.resolve(false);
			store.set({
				confirm: {
					title: opts.title,
					message: opts.message,
					confirmLabel: opts.confirmLabel ?? "Confirm",
					danger: opts.danger ?? true,
					resolve: (ok: boolean) => {
						store.set({ confirm: null });
						resolve(ok);
					},
				},
			});
		});
	}
}

export const app = new AppController();
