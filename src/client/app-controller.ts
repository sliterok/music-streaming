import {
	STATION_LIMITS,
	cleanPresetName,
	findPreset,
	normalizeStationFilter,
	stationFilterKey,
	type StationFilter,
	type StationPreset,
} from "../shared/station-filter.ts";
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
import { ApiError, setGuestIdentity, vds } from "./api/vds.ts";
import { AudioEngine } from "./audio/audio-engine.ts";
import { LocalBridge, readLocalBridgeParams } from "./bridge/local-bridge.ts";
import { SlaveBridge, type DataSaverSetting, type RemoteLinkSnapshot, type RemoteLinkState } from "./bridge/slave-bridge.ts";
import type { EngineBridge } from "./bridge/types.ts";
import { copyText } from "./lib/clipboard.ts";
import { isMobileScreen, myDeviceId, myDeviceName } from "./lib/device.ts";
import { computeHueFromString, formatYearRange } from "./lib/format.ts";
import { initPwaInstall, registerPwaServiceWorker, triggerPwaInstall } from "./lib/pwa.ts";
import { fileMatchesStatus, normalizeTrackPath } from "./lib/tracks.ts";
import { canNarrow, decadesOf, toggleDecade } from "./lib/tuner.ts";
import {
	DEFAULT_RELEASE_URL,
	TAB_IDS,
	activeStation,
	emptyTuner,
	findMatchingTrackFavorite,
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
/** Releases the tuner shows from the station it is editing. */
const TUNER_SAMPLE_SIZE = 8;

const EMPTY_EVENTS: EngineEvents = { deadReleaseIds: [], discoveredFiles: [] };
const PENDING_PAIR_KEY = "torrent_radio_pending_pair";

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
	/** Switch counter captured when the status was requested: stale if a track change began since. */
	switchSeq?: number;
	/** The (provisional) result of the track change in progress. */
	fromSwitch?: boolean;
}

/** The account's shared playhead as last received, for following another device. */
interface SharedPlayhead {
	slotId: number;
	position: number;
	duration: number;
	playing: boolean;
	deviceId: string | null;
	deviceName: string | null;
	/** performance.now() when it was received. */
	at: number;
}

/** A position jump smaller than this is not worth a seek on handover. */
const HANDOVER_SEEK_MIN_SEC = 1.5;
/** How often the player's position bounds a remote device's read-ahead. */
const PLAYHEAD_SYNC_MS = 1000;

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
		filePath: demo.filePath,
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
		playback: null,
		events: EMPTY_EVENTS,
	};
}

function sameRelease(a: { dbId: number | null; magnet: string | null }, b: { dbId: number | null; magnet: string | null }): boolean {
	if (a.dbId && b.dbId) return a.dbId === b.dbId;
	return Boolean(a.magnet && a.magnet === b.magnet);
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
		filePath: next.filePath,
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
		playback: null,
		events: EMPTY_EVENTS,
	};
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
	/**
	 * A track change the listener asked for is on its way to the engine. Until
	 * it lands the old track must not resume, and statuses that may predate it
	 * are ignored (they would load the old track again).
	 */
	private switching = false;
	private switchSeq = 0;
	private claimInFlight = false;
	private claimEpoch = 0;
	private modeEpoch = 0;
	private modesInFlight = 0;
	private coverKey: string | null = null;
	private shared: SharedPlayhead | null = null;
	private followTimer: ReturnType<typeof setInterval> | null = null;
	/** Slots whose playback reached `playing` (stream failures before that mean streaming is broken). */
	private readonly startedSlots = new Set<number>();
	private readonly streamRetries = new Map<number, number>();
	private preloadAskedFor: { slotId: number; at: number } | null = null;
	private lastPlayheadSync = 0;

	// Catalog bookkeeping
	private savedResume: { release: ReleaseItem; filename: string; position: number; duration: number } | null = null;
	private restoredSlotId: number | null = null;
	private restoredSeek: { slotId: number; position: number; duration: number } | null = null;
	private bootstrappingBridge = false;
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
	private tunerPreviewSeq = 0;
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
			if (!local?.embedded) {
				registerPwaServiceWorker();
				initPwaInstall((pwaInstall) => store.set({ pwaInstall }));
			}
			this.updateMode();
			this.checkUrlAuthParams();

			await this.loadFavorites();
			void this.loadHistory(true);
			await this.loadFiltersAndSettings();
			void this.loadReleaseCounts();
			void this.loadPairedEngines();

			if (this.local) {
				void this.syncMasterSession();
				setInterval(() => void this.syncMasterSession(), MASTER_SESSION_REFRESH_MS);
				await this.bootstrapBridge(this.local);
				this.startPolling();
			} else {
				this.maybeStartRemote();
			}
			await this.refreshStatus();
			this.checkPendingPairPrompt();
		} catch (err) {
			console.error("Init error", err);
		} finally {
			store.set({ ready: true });
		}
	}

	private async loadFiltersAndSettings() {
		const presets = this.loadPresets();
		try {
			const filters = await vds.getFilters();
			const genreCounts = filters.genreCounts ?? (filters.genres || []).map((genre) => ({ genre, count: 0 }));
			const activeFilter = filters.currentFilter ?? null;
			// The tuner opens on the station that is playing.
			store.set({ genreCounts, catalogDecades: decadesOf(filters.years || []), activeFilter, tuner: activeStation(activeFilter) });
		} catch (err) {
			console.warn("Filters load error", err);
		}
		try {
			const settings = await vds.getUserSettings();
			if (settings) {
				const patch: Partial<AppState> = {};
				if (isShuffleMode(settings.shuffle_mode)) patch.shuffleMode = settings.shuffle_mode;
				if (isLoopMode(settings.loop_mode)) patch.loopMode = settings.loop_mode;
				store.set(patch);
				if (settings.volume !== undefined && settings.volume !== null) this.applyVolume(settings.volume, false);
				if (settings.last_release && settings.last_release.magnet) {
					this.savedResume = {
						release: settings.last_release,
						filename: settings.last_filename || "",
						position: Math.max(0, Number(settings.playback_position) || 0),
						duration: Math.max(0, Number(settings.playback_duration) || 0),
					};
				} else {
					this.savedResume = null;
				}
			}
		} catch (err) {
			console.warn("Settings load error", err);
		}
		await presets;
		const { presets: saved, tuner } = store.get();
		store.set({ tunerPresetId: findPreset(saved, tuner)?.id ?? null });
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
			if (this.remote) void this.bootstrapBridge(this.remote);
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
		if (params.get("pair")) {
			const code = params.get("pair") || "";
			params.delete("pair");
			changed = true;
			try {
				sessionStorage.setItem(PENDING_PAIR_KEY, code);
			} catch {}
		}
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
		void this.loadFiltersAndSettings();
		await this.syncMasterSession();
		void this.loadPairedEngines();
		this.maybeStartRemote();
		void this.refreshStatus();
		this.checkPendingPairPrompt();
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
			store.set({ user: null, authModalOpen: false, pairedEngines: [] });
			await this.fetchCurrentUser();
			void this.loadHistory(true);
			void this.loadFavorites();
			void this.loadReleaseCounts();
			void this.loadFiltersAndSettings();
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
			// Pushes arrive in order with RPC replies, so only an in-flight track change can outdate them.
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

	setDataSaver(setting: DataSaverSetting) {
		this.remote?.setDataSaver(setting);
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
			const switchSeq = this.switchSeq;
			const status = await bridge.getStatus();
			if (bridge !== this.bridge) return;
			this.applyEngineStatus(status, { allowHandover: claimEpoch === this.claimEpoch, modeEpoch, switchSeq });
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
		if (!opts.fromSwitch) {
			// Produced before the track change the listener just asked for: it would bring the old track back.
			if (this.switching) return;
			if (opts.switchSeq !== undefined && opts.switchSeq !== this.switchSeq) return;
		}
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

		this.updateShared(status);

		if (status.slotId && status.slotId !== this.loadedSlotId && status.slotId !== this.loadingSlotId) {
			const mine = !status.activeDeviceId || status.activeDeviceId === myDeviceId;
			if (this.wantPlaying && mine) void this.loadSlot(status.slotId, true);
			// Local audio is free to preload; a remote device only fetches what it plays.
			else if (!this.wantPlaying && bridge.kind === "local") {
				const startAt = this.restoredSeek?.slotId === status.slotId ? this.restoredSeek.position : 0;
				void this.loadSlot(status.slotId, false, startAt);
			}
		}

		void this.updateCover(status);
		if (status.dbId && status.dbId !== this.drawerTorrentId && !this.drawerFetching) void this.loadDrawer();
		this.updateMediaMetadata();

		const keep = [status.slotId, status.nextSlotId, this.loadedSlotId, this.loadingSlotId].filter(
			(id): id is number => typeof id === "number",
		);
		bridge.retainTracks(keep);
		this.maybePreloadNext();
	}

	/** Remembers where the account's playhead is, to follow it and to resume from it here. */
	private updateShared(status: EngineStatus) {
		const pb = status.playback;
		this.shared =
			pb && pb.slotId === status.slotId
				? {
						slotId: pb.slotId,
						position: pb.position,
						duration: pb.duration,
						playing: pb.playing,
						deviceId: pb.deviceId,
						deviceName: pb.deviceName,
						at: performance.now(),
					}
				: null;
		this.syncTime();
	}

	/** The shared playhead of a slot right now (extrapolated while it plays). */
	private sharedPosition(slotId: number | null): number | null {
		const s = this.shared;
		if (!s || s.slotId !== slotId) return null;
		const position = s.position + (s.playing ? (performance.now() - s.at) / 1000 : 0);
		return s.duration > 0 ? Math.min(position, s.duration) : position;
	}

	/** This device is idle while the account's playhead lives elsewhere: show that one. */
	private isFollowing(): boolean {
		const slotId = this.lastEngineStatus?.slotId ?? null;
		const s = this.shared;
		if (!slotId || !s || s.slotId !== slotId) return false;
		if (this.wantPlaying && this.loadedSlotId === slotId) return false;
		return s.deviceId !== myDeviceId || this.loadedSlotId !== slotId;
	}

	/**
	 * Fetches the next track's head once the current one is flowing, so a skip
	 * starts at once. The bridge's data policy decides how much, and how close to
	 * the end of the current track (data saver waits until the last seconds).
	 */
	private maybePreloadNext() {
		const bridge = this.bridge;
		const status = this.lastEngineStatus;
		if (!bridge || bridge.kind !== "slave" || !status?.nextSlotId || !status.nextTrackReady) return;
		if (!this.wantPlaying || this.switching || this.loadedSlotId !== status.slotId) return;
		const el = this.audio.el;
		if (el.paused || el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || el.currentTime < 3) return;
		const next = status.nextSlotId;
		if (bridge.isPreloaded(next)) return;
		const asked = this.preloadAskedFor;
		if (asked && asked.slotId === next && performance.now() - asked.at < 15_000) return;
		const duration = this.audio.duration;
		const remaining = duration > 0 ? duration - el.currentTime : Infinity;
		if (bridge.preloadTrack(next, remaining)) this.preloadAskedFor = { slotId: next, at: performance.now() };
	}

	private onNewSlot(status: EngineStatus) {
		this.setAmbientHue(status.title || status.filename);
		if (status.slotId && status.slotId !== this.restoredSlotId && status.dbId && status.filename) {
			this.restoredSlotId = null;
			this.restoredSeek = null;
			vds.reportPlayback({
				last_torrent_id: status.dbId,
				last_filename: status.filePath || status.filename,
				position: 0,
				duration: 0,
				isPlaying: this.wantPlaying,
				deviceId: myDeviceId,
			}).catch(() => {});
		}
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
			filename: meta.filePath || meta.filename,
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

	/**
	 * Initializes a newly connected engine: if it is idle and the VDS remembers
	 * the user's last release/track/position, restores it paused before queueing
	 * upcoming station candidates behind it.
	 */
	private async bootstrapBridge(bridge: EngineBridge) {
		if (this.bootstrappingBridge) return;
		this.bootstrappingBridge = true;
		try {
			const current = await bridge.getStatus().catch(() => null);
			if (bridge !== this.bridge) return;
			if (current && (current.hasSlot || current.slotId || current.isInitializing)) {
				this.savedResume = null;
				this.applyEngineStatus(current, { allowHandover: true });
				if ((current.candidateCount ?? 0) < LOW_CANDIDATES) void this.feedCandidates(false);
				return;
			}
			const saved = this.savedResume;
			if (saved) {
				this.savedResume = null;
				const resumePos =
					saved.position > 1 && (saved.duration <= 0 || saved.position < saved.duration - 2) ? saved.position : 0;
				const { shuffleMode, loopMode } = store.get();
				store.set({ playLabel: "Restoring last release..." });
				try {
					await bridge.setModes({ shuffleMode, loopMode }).catch(() => {});
					const restored = await bridge.play({
						release: toReleaseRef(saved.release),
						filename: saved.filename || undefined,
					});
					if (bridge === this.bridge && restored.slotId) {
						this.restoredSlotId = restored.slotId;
						this.restoredSeek = resumePos > 0 ? { slotId: restored.slotId, position: resumePos, duration: saved.duration } : null;
						this.skipNextHistoryRecord = true;
						await bridge
							.reportPlayback({
								deviceId: myDeviceId,
								deviceName: myDeviceName,
								slotId: restored.slotId,
								position: resumePos,
								duration: saved.duration,
								playing: false,
							})
							.catch(() => {});
						const seeded: EngineStatus = {
							...restored,
							playback: {
								slotId: restored.slotId,
								position: resumePos,
								duration: saved.duration,
								playing: false,
								deviceId: myDeviceId,
								deviceName: myDeviceName,
								ageMs: 0,
							},
						};
						store.set({ playLabel: null });
						this.applyEngineStatus(seeded, { allowHandover: false, fromSwitch: true });
						await this.feedCandidates(false);
						return;
					}
				} catch (err) {
					console.warn("Could not restore previous release:", errorMessage(err));
					store.set({ playLabel: null });
				}
			}
			await this.feedCandidates(false);
		} finally {
			this.bootstrappingBridge = false;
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

	/**
	 * Points the player at a slot. `startAt` resumes mid-track (handover from
	 * another device); a remote device then only fetches from that point on.
	 */
	private async loadSlot(slotId: number, autoplay: boolean, startAt = 0) {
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
		this.audio.load(url, startAt);
		bridge.setPlayhead(slotId, startAt, 0);
		this.syncTime();

		if (!this.wantPlaying) {
			this.audio.transitioning = false;
			return;
		}
		await this.playLoaded();
	}

	/** Starts the loaded track; never called while it is not the engine's current one. */
	private async playLoaded() {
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
		const currentlyPlaying = this.wantPlaying || !this.audio.el.paused;
		const shouldPlay = force ?? !currentlyPlaying;
		if (!shouldPlay) {
			this.pausePlayback(Boolean(this.bridge));
			return;
		}
		if (!this.requirePlayback()) return;
		void this.startPlayback();
	}

	private async startPlayback() {
		this.wantPlaying = true;
		store.set({ isPlaying: true });
		this.audio.setPlaybackState(true);
		const status = this.lastEngineStatus;
		const claim = status?.activeDeviceId === myDeviceId ? Promise.resolve() : this.claimPlayback();

		if (this.switching) {
			// The new track starts as soon as the engine confirms it; the old one stays stopped.
			this.audio.holdSession();
			return;
		}
		if (!status?.slotId) {
			// Nothing is ready yet: playback starts as soon as the engine reports a track.
			store.set({ playLabel: "Connecting to BitTorrent swarm..." });
			await this.feedCandidates(false);
			await claim;
			await this.refreshStatus();
			return;
		}

		// Continue where the account's playhead is (another device may have been playing).
		const resumeAt = this.sharedPosition(status.slotId);
		if (this.loadedSlotId !== status.slotId) {
			if (this.loadingSlotId !== status.slotId) void this.loadSlot(status.slotId, true, resumeAt ?? 0);
			else this.audio.holdSession();
			return;
		}
		if (resumeAt !== null && this.shared?.deviceId !== myDeviceId) {
			const el = this.audio.el;
			if (Math.abs((el.currentTime || 0) - resumeAt) > HANDOVER_SEEK_MIN_SEC) this.audio.seek(resumeAt);
		}
		await this.playLoaded();
	}

	private pausePlayback(report: boolean) {
		this.wantPlaying = false;
		this.audio.pause();
		this.audio.setPlaybackState(false);
		store.set({ isPlaying: false, playLabel: null });
		this.stopProgressReporting();
		if (report) this.reportProgress({ isPlaying: false });
		this.syncTime();
	}

	private async claimPlayback() {
		const bridge = this.bridge;
		if (!bridge) return;
		this.claimInFlight = true;
		const switchSeq = this.switchSeq;
		try {
			const status = await bridge.claim({ deviceId: myDeviceId, deviceName: myDeviceName });
			this.claimEpoch++;
			if (bridge === this.bridge) {
				this.applyEngineStatus(status, { allowHandover: false, switchSeq });
				// Audio often starts before the claim is confirmed, and that first report was held
				// back: share the playhead now so the other devices follow without waiting.
				if (this.wantPlaying && !this.audio.el.paused) this.reportProgress();
			}
		} catch (err) {
			console.warn("Playback claim failed:", errorMessage(err));
		} finally {
			this.claimInFlight = false;
		}
	}

	/**
	 * Begins a track change the listener asked for: the old track stops at once
	 * (the OS media session is held meanwhile) and cannot be resumed until the
	 * engine has answered.
	 */
	private beginSwitch(label: string): number {
		const seq = ++this.switchSeq;
		this.switching = true;
		this.restoredSeek = null;
		this.restoredSlotId = null;
		if (!this.audio.el.paused) {
			this.audio.transitioning = true;
			this.audio.el.pause();
		}
		if (this.wantPlaying) this.audio.holdSession();
		store.set({ playLabel: label, swarm: "buffering" });
		return seq;
	}

	/** Ends a track change: starts the confirmed track, or resumes if nothing changed. */
	private endSwitch(seq: number, failed: boolean) {
		if (seq !== this.switchSeq) return;
		this.switching = false;
		const status = this.lastEngineStatus;
		if (failed) {
			store.set({ playLabel: null });
			this.audio.transitioning = false;
		}
		if (!this.wantPlaying) {
			// Paused: the new track waits for play, so nothing is loading any more.
			store.set({ playLabel: null });
			if (this.audio.el.paused) this.audio.releaseSession();
			return;
		}
		if (!status?.slotId) return;
		if (this.loadedSlotId === status.slotId) {
			if (this.audio.el.paused && this.loadingSlotId === null) void this.playLoaded();
		} else if (this.loadingSlotId !== status.slotId) {
			void this.loadSlot(status.slotId, true);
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
	 * Moves to the next track (`release`: to another release). When the engine
	 * already has that track prefetched the audio switches immediately and the
	 * engine is told afterwards.
	 */
	private async advance(label: string, release = false) {
		const bridge = this.bridge;
		if (!bridge || this.advancing) return;
		this.advancing = true;
		const seq = this.beginSwitch(label);
		let failed = false;
		try {
			const last = this.lastEngineStatus;
			const next = last?.next ?? null;
			const fastPath = last && next && (!release || !sameRelease(last, next)) ? promoteNext(last) : null;
			if (fastPath) {
				this.applyEngineStatus(fastPath, { allowHandover: false, fromSwitch: true });
			} else if (release || (last?.candidateCount ?? 0) < LOW_CANDIDATES) {
				await this.feedCandidates(false);
			}
			const status = release ? await bridge.skipRelease() : await bridge.skip();
			if (bridge !== this.bridge || seq !== this.switchSeq) return;
			this.applyEngineStatus(status, { allowHandover: false, fromSwitch: true });
			if (!status.slotId) throw new Error(status.lastError || "No playable track found");
		} catch (err) {
			failed = true;
			console.error("Skip error", err);
			this.toast(release ? "Failed to switch release" : "Failed to switch track", "error");
		} finally {
			this.advancing = false;
			this.endSwitch(seq, failed);
		}
	}

	async skip() {
		if (!this.requirePlayback()) return;
		await this.advance("Loading Next...");
	}

	/** Leaves the current release for another one (the next-track button stays within it when shuffle is off). */
	async nextRelease() {
		if (!this.requirePlayback()) return;
		await this.advance("Loading next release...", true);
	}

	/** Replaces the engine queue (dropping its prefetched track) and moves on. */
	private async skipAfterQueueChange(label: string) {
		const bridge = this.bridge;
		if (!bridge) return;
		const seq = this.beginSwitch(label);
		let failed = false;
		try {
			await this.feedCandidates(true);
			const status = await bridge.skipRelease();
			if (bridge === this.bridge && seq === this.switchSeq) this.applyEngineStatus(status, { allowHandover: false, fromSwitch: true });
			if (!status.slotId) failed = true;
		} catch (err) {
			failed = true;
			throw err;
		} finally {
			this.endSwitch(seq, failed);
		}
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
			if (store.get().shuffleMode === "sequential" && status?.dbId && (status.filePath || status.filename)) {
				const { files } = await bridge.getCurrentFiles();
				const idx = files.findIndex((f) => fileMatchesStatus(f, status));
				const prevFile = idx > 0 ? files[idx - 1] : undefined;
				if (prevFile) {
					await this.playSpecificTrack(status.dbId, prevFile.path || prevFile.name);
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
			await this.switchTo("Loading previous track...", () =>
				bridge.play({ release: toReleaseRef(prev.release), filename: prev.filename }),
			).catch((err: unknown) => {
				this.skipNextHistoryRecord = false;
				throw err;
			});
		} catch (err) {
			console.error("Prev track error", err);
			this.toast("Failed to load previous track", "error");
		}
	}

	async playSpecificTrack(torrentId: number, filename: string | null = null) {
		if (!this.requirePlayback()) return;
		const bridge = this.bridge;
		if (!bridge) return;
		try {
			await this.switchTo("Loading selected track...", async () => {
				const release = await vds.getRelease(torrentId);
				return await bridge.play({ release: toReleaseRef(release), filename });
			});
		} catch (err) {
			console.error("Play specific track error", err);
			this.toast("Failed to load selected track", "error");
		}
	}

	/** Plays what `request` makes the engine's current track, here, from its start. */
	private async switchTo(label: string, request: () => Promise<EngineStatus>) {
		const bridge = this.bridge;
		if (!bridge) return;
		const wasPlaying = this.wantPlaying;
		const seq = this.beginSwitch(label);
		this.wantPlaying = true;
		store.set({ isPlaying: true });
		this.audio.setPlaybackState(true);
		this.audio.holdSession();
		void this.claimPlayback();
		let failed = true;
		try {
			const status = await request();
			if (bridge === this.bridge && seq === this.switchSeq) {
				this.applyEngineStatus(status, { allowHandover: false, fromSwitch: true });
				failed = !status.slotId;
			}
		} finally {
			// A failed pick must not wake up the track that was paused before it.
			if (failed && !wasPlaying && seq === this.switchSeq) this.pausePlayback(false);
			this.endSwitch(seq, failed);
		}
	}

	seekTo(time: number, report = false) {
		const duration = this.audio.duration;
		if (!duration) return;
		this.restoredSeek = null;
		const target = Math.max(0, Math.min(duration, time));
		this.audio.el.currentTime = target;
		// A remote device fetches from the new position right away.
		if (this.loadedSlotId) this.bridge?.setPlayhead(this.loadedSlotId, target, duration);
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
		const switchSeq = this.switchSeq;
		try {
			const status = await bridge.setModes(modes);
			this.modesInFlight--;
			if (bridge === this.bridge) this.applyEngineStatus(status, { allowHandover: false, switchSeq });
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

	/**
	 * Publishes the playhead for the UI: this device's own player, or, while it
	 * is idle, the account's shared playhead (another device playing).
	 */
	private syncTime() {
		const following = this.isFollowing();
		const shared = this.shared;
		if (following && shared) {
			const local = this.loadedSlotId === shared.slotId;
			store.set({
				currentTime: this.sharedPosition(shared.slotId) ?? 0,
				duration: shared.duration || (local ? this.audio.duration : 0),
				bufferedFrac: local ? this.audio.bufferedFraction() : 0,
				remotePlayer: shared.playing && shared.deviceId !== myDeviceId ? shared.deviceName || "another device" : null,
			});
		} else {
			const el = this.audio.el;
			const current = this.lastEngineStatus?.slotId ?? null;
			const showLocal = current === null || this.loadedSlotId === current;
			const pending = showLocal && this.restoredSeek && this.restoredSeek.slotId === current ? this.restoredSeek : null;
			if (pending && el.readyState >= HTMLMediaElement.HAVE_METADATA) this.restoredSeek = null;
			const localTime = el.currentTime || 0;
			const localDuration = this.audio.duration;
			store.set({
				currentTime: showLocal ? (localTime > 0 || !pending ? localTime : pending.position) : 0,
				duration: showLocal ? (localDuration > 0 || !pending ? localDuration : pending.duration) : 0,
				bufferedFrac: showLocal ? this.audio.bufferedFraction() : 0,
				remotePlayer: null,
			});
			this.audio.updatePositionState();
		}
		this.syncFollowTimer(following && Boolean(shared?.playing));
	}

	/** Moves the displayed time of a device playing elsewhere between status updates. */
	private syncFollowTimer(active: boolean) {
		if (active && !this.followTimer) {
			this.followTimer = setInterval(() => this.syncTime(), 500);
		} else if (!active && this.followTimer) {
			clearInterval(this.followTimer);
			this.followTimer = null;
		}
	}

	private reportProgress(extra: { isPlaying?: boolean; position?: number; keepalive?: boolean } = {}) {
		const hasExtra = extra.isPlaying !== undefined || extra.position !== undefined;
		const duration = this.audio.duration;
		if (!hasExtra && !duration) return;
		const el = this.audio.el;
		const position = extra.position ?? (Number.isFinite(el.currentTime) ? el.currentTime : 0);
		const playing = extra.isPlaying ?? !el.paused;
		const status = this.lastEngineStatus;
		const loadedMatch = Boolean(status && this.loadedSlotId && status.slotId === this.loadedSlotId);
		if (!document.hidden || hasExtra || extra.keepalive) {
			vds.reportPlayback(
				{
					position,
					duration,
					isPlaying: playing,
					deviceId: myDeviceId,
					...(loadedMatch && status?.dbId ? { last_torrent_id: status.dbId } : {}),
					...(loadedMatch && status?.filename ? { last_filename: status.filePath || status.filename } : {}),
				},
				{ keepalive: extra.keepalive },
			).catch(() => {});
		}
		this.reportToEngine(position, duration, playing);
	}

	private flushPlaybackBeforeLeave() {
		const status = this.lastEngineStatus;
		const slotId = this.loadedSlotId;
		if (!status || !slotId || status.slotId !== slotId || !status.dbId || !status.filename) return;
		const el = this.audio.el;
		const position = Number.isFinite(el.currentTime) ? el.currentTime : 0;
		const duration = this.audio.duration;
		if (position <= 0 && duration <= 0) return;
		vds.reportPlayback(
			{
				position,
				duration,
				isPlaying: false,
				deviceId: myDeviceId,
				last_torrent_id: status.dbId,
				last_filename: status.filePath || status.filename,
			},
			{ keepalive: true },
		).catch(() => {});
	}

	/** Shares this device's playhead through the engine with the account's other devices. */
	private reportToEngine(position: number, duration: number, playing: boolean) {
		const bridge = this.bridge;
		const status = this.lastEngineStatus;
		const slotId = this.loadedSlotId;
		if (!bridge || !slotId || !status || status.slotId !== slotId) return;
		if (status.activeDeviceId && status.activeDeviceId !== myDeviceId) return;
		bridge
			.reportPlayback({ deviceId: myDeviceId, deviceName: myDeviceName, slotId, position, duration, playing })
			.catch(() => {});
	}

	private startProgressReporting() {
		this.stopProgressReporting();
		this.progressTimer = setInterval(() => {
			if (this.wantPlaying && !this.audio.el.paused) this.reportProgress();
		}, PROGRESS_REPORT_MS);
	}

	private stopProgressReporting() {
		if (this.progressTimer) clearInterval(this.progressTimer);
		this.progressTimer = null;
	}

	private bindAudioEvents() {
		const el = this.audio.el;
		const sync = () => this.syncTime();
		el.addEventListener("timeupdate", () => this.onTimeUpdate());
		el.addEventListener("progress", sync);
		el.addEventListener("durationchange", () => this.onTimeUpdate(true));
		el.addEventListener("loadedmetadata", () => this.onTimeUpdate(true));
		el.addEventListener("seeking", () => this.onTimeUpdate(true));
		el.addEventListener("waiting", () => {
			if (this.wantPlaying) store.set({ swarm: "buffering", playLabel: "Buffering..." });
		});
		el.addEventListener("playing", () => {
			this.wantPlaying = true;
			if (this.loadedSlotId) {
				this.startedSlots.add(this.loadedSlotId);
				this.streamRetries.delete(this.loadedSlotId);
			}
			store.set({ swarm: "live", playLabel: null, isPlaying: true });
			this.recordPlayedSlot();
			this.audio.setPlaybackState(true);
			this.startProgressReporting();
			this.reportProgress({ isPlaying: true });
		});
		el.addEventListener("pause", () => {
			if (this.audio.transitioning || this.advancing || this.switching) return;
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
			if (!this.wantPlaying) return;
			if (!this.bridge) {
				this.pausePlayback(false);
				return;
			}
			if (this.recoverStream()) return;
			store.set({ swarm: "danger", playLabel: null });
			this.toast("Playback error — skipping to the next track", "error");
			void this.advance("Loading Next...");
		});
	}

	private onTimeUpdate(force = false) {
		this.syncTime();
		const slotId = this.loadedSlotId;
		const bridge = this.bridge;
		if (!slotId || !bridge) return;
		const now = performance.now();
		if (!force && now - this.lastPlayheadSync < PLAYHEAD_SYNC_MS) return;
		this.lastPlayheadSync = now;
		bridge.setPlayhead(slotId, this.audio.el.currentTime || 0, this.audio.duration);
		this.maybePreloadNext();
	}

	/**
	 * A remote stream broke: retry once where it stopped (the link may have
	 * dropped), then fetch the track whole instead of streaming it.
	 */
	private recoverStream(): boolean {
		const bridge = this.bridge;
		const slotId = this.loadedSlotId;
		if (!bridge || bridge.kind !== "slave" || !slotId) return false;
		const attempt = (this.streamRetries.get(slotId) ?? 0) + 1;
		this.streamRetries.set(slotId, attempt);
		const position = this.audio.el.currentTime || 0;
		if (attempt === 1) {
			this.toast("Stream interrupted — reconnecting to your desktop", "info");
		} else if (attempt > 2 || !bridge.streamFailed(slotId, !this.startedSlots.has(slotId))) {
			return false;
		}
		this.loadedSlotId = null;
		store.set({ swarm: "buffering", playLabel: "Reconnecting..." });
		void this.loadSlot(slotId, true, position);
		return true;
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
			// Progress reports keep running while hidden: other devices follow this playhead.
			if (document.hidden) {
				this.flushPlaybackBeforeLeave();
				this.stopPolling();
			} else {
				void this.refreshStatus();
				this.startPolling();
			}
			this.syncEngineStatsPolling();
		});

		window.addEventListener("pagehide", () => this.flushPlaybackBeforeLeave());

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
					else if (key === "n") void this.nextRelease();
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
		const previous = store.get().activeTab;
		store.set({ activeTab: tab });
		if (tab === "tabHistory") void this.loadHistory(true);
		else if (tab === "tabFavorites") void this.loadFavorites();
		else if (tab === "tabReleases") void this.loadReleases(true);
		// Likes and history move "liked only" / "unheard" pools while the tuner is closed.
		else if (tab === "tabConstructor" && previous !== tab) void this.refreshTunerPreview();
		else if (tab === "tabEngine") void this.loadPairedEngines();
		this.syncEngineStatsPolling();
	}

	// ==================== Headless engine pairing ====================

	private checkPendingPairPrompt() {
		let code: string | null = null;
		try {
			code = sessionStorage.getItem(PENDING_PAIR_KEY);
		} catch {}
		if (!code) return;
		if (isGitHubUser(store.get().user)) {
			try {
				sessionStorage.removeItem(PENDING_PAIR_KEY);
			} catch {}
		}
		void this.openPairModal(code);
	}

	async openPairModal(code: string) {
		const clean = code.trim();
		if (!clean) return;
		store.set({ pairModal: { code: clean, deviceName: "", status: "loading" } });
		try {
			const info = await vds.getPairingInfo(clean);
			store.set({ pairModal: { code: info.code, deviceName: info.deviceName, status: info.status } });
		} catch (err) {
			store.set({
				pairModal: {
					code: clean,
					deviceName: "",
					status: "error",
					error: errorMessage(err),
				},
			});
		}
	}

	closePairModal() {
		try {
			sessionStorage.removeItem(PENDING_PAIR_KEY);
		} catch {}
		store.set({ pairModal: null });
	}

	async approvePairing(name?: string) {
		const modal = store.get().pairModal;
		if (!modal || modal.busy) return;
		store.set({ pairModal: { ...modal, busy: true, error: undefined } });
		try {
			const res = await vds.approvePairing(modal.code, name?.trim() || modal.deviceName);
			try {
				sessionStorage.removeItem(PENDING_PAIR_KEY);
			} catch {}
			store.set({ pairModal: { ...modal, deviceName: res.engine.name, status: "approved", busy: false } });
			this.toast(`Linked ${res.engine.name} to your account`, "success");
			void this.loadPairedEngines();
			this.maybeStartRemote();
		} catch (err) {
			store.set({ pairModal: { ...modal, busy: false, error: errorMessage(err) } });
		}
	}

	async denyPairing() {
		const modal = store.get().pairModal;
		if (!modal || modal.busy) return;
		try {
			await vds.denyPairing(modal.code);
		} catch {}
		this.closePairModal();
		this.toast("Pairing request declined");
	}

	async loadPairedEngines() {
		if (!isGitHubUser(store.get().user)) {
			store.set({ pairedEngines: [] });
			return;
		}
		try {
			const res = await vds.listPairedEngines();
			store.set({ pairedEngines: res.engines || [] });
		} catch {}
	}

	async revokePairedEngine(id: number, name: string) {
		const ok = await this.confirm({
			title: "Unlink Engine?",
			message: `Revoke access for "${name}"? It will disconnect immediately and require --pair again.`,
			confirmLabel: "Revoke",
			danger: true,
		});
		if (!ok) return;
		try {
			await vds.revokePairedEngine(id);
			this.toast(`Revoked ${name}`, "info");
			await this.loadPairedEngines();
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	openDesktopPrompt() {
		store.set({ desktopPromptOpen: true });
	}

	closeDesktopPrompt() {
		store.set({ desktopPromptOpen: false });
	}

	async installPwa() {
		const state = store.get().pwaInstall;
		if (state === "ios-manual") {
			this.toast("In Safari, tap Share → Add to Home Screen", "info");
			return;
		}
		const outcome = await triggerPwaInstall();
		if (outcome === "accepted") {
			store.set({ pwaInstall: "installed" });
			this.toast("Torrent Radio installed on your device", "success");
		} else if (outcome === "dismissed") {
			store.set({ pwaInstall: "unsupported" });
		}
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
			const normTarget = normalizeTrackPath(filename);
			const others = s.favorites.filter(
				(f) =>
					!(
						f.type === "track" &&
						(f.filename === filename || (normTarget && normalizeTrackPath(f.filename) === normTarget)) &&
						(!title || f.title === title || f.release_title === title)
					),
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
		const existing = findMatchingTrackFavorite(store.get().favorites, status.title, status.filename, status.filePath);
		const targetFile = existing?.filename || status.filePath || status.filename;
		try {
			const res = await vds.toggleTrackFavorite({
				title: status.title,
				filename: targetFile,
				genre: status.genre,
				year_start: status.year_start,
				year_end: status.year_end,
				torrent_id: status.dbId,
			});
			const isFav = res.isFavorite === 1;
			this.patchFavoriteTrack(status.title, targetFile, status.dbId, isFav, status);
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
		const existing = findMatchingTrackFavorite(store.get().favorites, releaseTitle, file.name, file.path);
		const targetFile = existing?.filename || normalizeTrackPath(file.path || file.name) || file.name;
		try {
			const res = await vds.toggleTrackFavorite({ title: releaseTitle, filename: targetFile, torrent_id: releaseId });
			const isFav = Boolean(res.isFavorite);
			this.patchFavoriteTrack(releaseTitle, targetFile, releaseId, isFav);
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

	private setTuner(tuner: StationFilter) {
		store.set({ tuner });
		this.scheduleTunerPreview();
	}

	private patchTuner(patch: Partial<StationFilter>) {
		this.setTuner({ ...store.get().tuner, ...patch });
	}

	addTunerGroup() {
		const tuner = store.get().tuner;
		if (tuner.groups.length >= STATION_LIMITS.groups) return;
		this.patchTuner({ groups: [...tuner.groups, { operator: "OR", genres: [] }] });
	}

	removeTunerGroup(index: number) {
		this.patchTuner({ groups: store.get().tuner.groups.filter((_, i) => i !== index) });
	}

	setTunerGroupOperator(index: number, operator: "AND" | "OR") {
		this.patchTuner({ groups: store.get().tuner.groups.map((g, i) => (i === index ? { ...g, operator } : g)) });
	}

	/** Adds a genre to a group; an index past the last group starts a new one. */
	addTunerGenre(index: number, genre: string) {
		const tuner = store.get().tuner;
		if (!genre) return;
		const groups =
			index < tuner.groups.length
				? tuner.groups.map((g, i) => (i === index && !g.genres.includes(genre) ? { ...g, genres: [...g.genres, genre] } : g))
				: [...tuner.groups, { operator: "OR" as const, genres: [genre] }];
		this.patchTuner({ groups, excludeGenres: tuner.excludeGenres.filter((g) => g !== genre) });
	}

	removeTunerGenre(index: number, genre: string) {
		this.patchTuner({
			groups: store.get().tuner.groups.map((g, i) => (i === index ? { ...g, genres: g.genres.filter((x) => x !== genre) } : g)),
		});
	}

	/** Keeps only releases that also carry `genre`. */
	narrowTunerTo(genre: string) {
		const tuner = store.get().tuner;
		if (!canNarrow(tuner)) return;
		this.patchTuner({
			conjunction: "AND",
			groups: [...tuner.groups.filter((g) => g.genres.length > 0), { operator: "OR", genres: [genre] }],
			excludeGenres: tuner.excludeGenres.filter((g) => g !== genre),
		});
	}

	excludeTunerGenre(genre: string) {
		const tuner = store.get().tuner;
		if (!genre || tuner.excludeGenres.includes(genre) || tuner.excludeGenres.length >= STATION_LIMITS.excludeGenres) return;
		this.patchTuner({
			excludeGenres: [...tuner.excludeGenres, genre],
			groups: tuner.groups.map((g) => ({ ...g, genres: g.genres.filter((x) => x !== genre) })),
		});
	}

	removeTunerExclusion(genre: string) {
		this.patchTuner({ excludeGenres: store.get().tuner.excludeGenres.filter((g) => g !== genre) });
	}

	setTunerConjunction(conjunction: "AND" | "OR") {
		this.patchTuner({ conjunction });
	}

	/** Adds comma-separated title words to the include or exclude list. */
	addTunerTerms(field: "titleInclude" | "titleExclude", raw: string) {
		const current = store.get().tuner[field];
		const next = [...current];
		for (const term of raw.split(/[,;|]/)) {
			const clean = term.trim().replace(/\s+/g, " ").slice(0, STATION_LIMITS.termLength);
			if (clean && !next.some((t) => t.toLowerCase() === clean.toLowerCase())) next.push(clean);
		}
		if (next.length === current.length) return;
		const patch: Partial<StationFilter> = {};
		patch[field] = next.slice(0, STATION_LIMITS.titleTerms);
		this.patchTuner(patch);
	}

	removeTunerTerm(field: "titleInclude" | "titleExclude", term: string) {
		const patch: Partial<StationFilter> = {};
		patch[field] = store.get().tuner[field].filter((t) => t !== term);
		this.patchTuner(patch);
	}

	toggleTunerFlag(flag: "likedOnly" | "unplayedOnly") {
		const patch: Partial<StationFilter> = {};
		patch[flag] = !store.get().tuner[flag];
		this.patchTuner(patch);
	}

	setTunerYear(which: "from" | "to", raw: string) {
		const parsed = raw ? parseInt(raw, 10) : NaN;
		const value = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
		this.patchTuner(which === "from" ? { yearFrom: value } : { yearTo: value });
	}

	toggleTunerDecade(decade: number) {
		const { yearFrom, yearTo } = store.get().tuner;
		this.patchTuner(toggleDecade(decade, yearFrom, yearTo));
	}

	clearTunerYears() {
		this.patchTuner({ yearFrom: null, yearTo: null });
	}

	resetTuner() {
		store.set({ tunerPresetId: null });
		this.setTuner(emptyTuner());
	}

	/** Puts the station that is playing back into the tuner. */
	revertTuner() {
		const playing = activeStation(store.get().activeFilter);
		store.set({ tunerPresetId: findPreset(store.get().presets, playing)?.id ?? null });
		this.setTuner(playing);
	}

	/** Debounced; fetched only while the tuner is on screen. */
	private scheduleTunerPreview(delayMs = 220) {
		if (this.tunerTimer) clearTimeout(this.tunerTimer);
		this.tunerTimer = null;
		if (store.get().activeTab !== "tabConstructor") return;
		store.set({ tunerPreviewLoading: true });
		this.tunerTimer = setTimeout(() => void this.refreshTunerPreview(), delayMs);
	}

	/** Count, sample and leading genres of the tuner's station; also deals a new sample. */
	async refreshTunerPreview() {
		if (this.tunerTimer) clearTimeout(this.tunerTimer);
		this.tunerTimer = null;
		const seq = ++this.tunerPreviewSeq;
		store.set({ tunerPreviewLoading: true });
		try {
			const preview = await vds.previewFilter(store.get().tuner, TUNER_SAMPLE_SIZE);
			if (seq === this.tunerPreviewSeq) store.set({ tunerPreview: preview, tunerPreviewLoading: false });
		} catch (err) {
			console.warn("Tuner preview error", err);
			if (seq === this.tunerPreviewSeq) store.set({ tunerPreviewLoading: false });
		}
	}

	private async loadPresets() {
		try {
			const { presets } = await vds.listPresets();
			store.set({ presets: presets ?? [] });
		} catch (err) {
			console.warn("Presets load error", err);
		}
	}

	private storePreset(preset: StationPreset) {
		store.set((s) => ({
			presets: [...s.presets.filter((p) => p.id !== preset.id), preset].sort((a, b) =>
				a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
			),
		}));
	}

	loadPresetIntoTuner(id: number) {
		const preset = store.get().presets.find((p) => p.id === id);
		if (!preset) return;
		store.set({ tunerPresetId: id });
		this.setTuner(normalizeStationFilter(preset.filter));
	}

	/** Saves the tuner under `name`; a preset that already has the name is replaced. */
	async savePreset(name: string): Promise<boolean> {
		const clean = cleanPresetName(name);
		if (!clean) return false;
		const { tuner, presets } = store.get();
		const existing = presets.find((p) => p.name.toLowerCase() === clean.toLowerCase());
		try {
			const { preset } = existing ? await vds.updatePreset(existing.id, { filter: tuner }) : await vds.createPreset(clean, tuner);
			this.storePreset(preset);
			store.set({ tunerPresetId: preset.id });
			this.toast(existing ? `Updated “${preset.name}”` : `Saved “${preset.name}”`, "success");
			return true;
		} catch (err) {
			this.toast(errorMessage(err), "error");
			return false;
		}
	}

	async updatePresetFromTuner(id: number) {
		try {
			const { preset } = await vds.updatePreset(id, { filter: store.get().tuner });
			this.storePreset(preset);
			this.toast(`Updated “${preset.name}”`, "success");
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	async renamePreset(id: number, name: string): Promise<boolean> {
		const clean = cleanPresetName(name);
		if (!clean) return false;
		try {
			const { preset } = await vds.updatePreset(id, { name: clean });
			this.storePreset(preset);
			return true;
		} catch (err) {
			this.toast(errorMessage(err), "error");
			return false;
		}
	}

	async deletePreset(id: number) {
		const preset = store.get().presets.find((p) => p.id === id);
		if (!preset) return;
		const ok = await this.confirm({
			title: "Delete Preset?",
			message: `“${preset.name}” will be removed from your saved stations. What is playing now does not change.`,
			confirmLabel: "Delete",
		});
		if (!ok) return;
		try {
			await vds.deletePreset(id);
			store.set((s) => ({
				presets: s.presets.filter((p) => p.id !== id),
				tunerPresetId: s.tunerPresetId === id ? null : s.tunerPresetId,
			}));
			this.toast(`Deleted “${preset.name}”`);
		} catch (err) {
			this.toast(errorMessage(err), "error");
		}
	}

	/** Switches to a saved station right away. */
	async tuneToPreset(id: number) {
		const preset = store.get().presets.find((p) => p.id === id);
		if (!preset) return;
		store.set({ tunerPresetId: id });
		this.setTuner(normalizeStationFilter(preset.filter));
		await this.applyStation(preset.filter, false);
	}

	/** Back to the whole catalog. */
	async tuneToAllReleases() {
		store.set({ tunerPresetId: null });
		this.setTuner(emptyTuner());
		await this.applyStation(emptyTuner(), false);
	}

	async applyTuner() {
		await this.applyStation(store.get().tuner, true);
	}

	private async applyStation(filter: StationFilter, showPlayer: boolean) {
		if (store.get().tunerApplying) return;
		const name = findPreset(store.get().presets, filter)?.name;
		if (stationFilterKey(filter) === stationFilterKey(activeStation(store.get().activeFilter))) {
			this.toast(name ? `Already tuned to “${name}”` : "This station is already playing");
			if (showPlayer) this.switchTab("tabPlayer");
			return;
		}
		store.set({ tunerApplying: true });
		try {
			const res = await vds.applyFilter(filter);
			if (res.currentFilter) store.set({ activeFilter: res.currentFilter });
			if (this.bridge) {
				await this.skipAfterQueueChange("Loading Next...").catch((err) => console.warn("Retune skip failed", err));
			} else {
				await this.refreshStatus();
			}
			this.toast(name ? `Tuned to “${name}”` : "Radio station filter applied", "success");
			if (showPlayer) this.switchTab("tabPlayer");
		} catch (err) {
			console.error("Apply station error", err);
			this.toast(err instanceof ApiError && err.status === 400 ? "No releases match this station" : "Failed to apply filter", "error");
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
