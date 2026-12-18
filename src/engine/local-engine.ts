import path from "node:path";
import MemoryChunkStore from "memory-chunk-store";
import mime from "mime-types";
import * as mm from "music-metadata";
import WebTorrent, { type Torrent, type TorrentFile, type TorrentWire } from "webtorrent";
import {
	isLoopMode,
	isShuffleMode,
	type AudioFileEntry,
	type EngineStatus,
	type EngineSummaryStats,
	type LoopMode,
	type PlaybackReport,
	type PlaybackSnapshot,
	type ReleaseFilesPayload,
	type ReleaseRef,
	type SeedingConfig,
	type SeedingStats,
	type ShuffleMode,
	type SlotSummary,
	type TorrentEntryStats,
	type TorrentRole,
	type TrackInfo,
	type TrayStats,
} from "../shared/types.ts";
import { SettingsStore, sanitizeSeedingConfig } from "./settings-store.ts";
import {
	IMAGE_EXTS,
	cleanFilenameDate,
	enhanceMagnet,
	isPlayableAudio,
	normalizeDir,
	normalizeFilePath,
	parseTrackFilename,
	pickTrackFromCandidates,
	scoreCoverFile,
	sortFileEntries,
	trackFileKey,
	type PickOptions,
} from "./track-utils.ts";

const METADATA_TIMEOUT_MS = 12_000;
const FIRST_FILE_DATA_TIMEOUT_MS = 20_000;
const RETIRE_GRACE_MS = 20_000;
const UPLOAD_SLOTS = 10;
const COVER_CACHE_LIMIT = 150;
const UPLOAD_POLICY_INTERVAL_MS = 3_000;
/** A prefetched (not yet playing) file is downloaded whole only up to this size... */
const NEXT_FULL_PREFETCH_MAX_BYTES = 64 * 1024 * 1024;
/** ...larger ones (long mixes) only get their head, so a skip wastes little. */
const NEXT_HEAD_PREFETCH_BYTES = 12 * 1024 * 1024;
/** A "playing" report older than this means the device went quiet. */
const PLAYBACK_REPORT_STALE_MS = 20_000;

export function audioMimeType(filename: string): string {
	return mime.lookup(filename) || "audio/mpeg";
}

/** How much of a slot's file to fetch from the swarm before it is playing. */
type SelectionScope = "full" | "head";

export interface CoverArt {
	mime: string;
	buffer: Buffer;
}

export interface EngineSlot {
	id: number;
	dbId: number | null;
	release: ReleaseRef;
	rawMagnet: string;
	title: string;
	releaseTitle: string;
	trackTitle: string;
	trackArtist: string;
	genre: string | null;
	year: number | null;
	year_start: number | null;
	year_end: number | null;
	torrent: Torrent;
	file: TorrentFile;
	filename: string;
	filePath: string;
	coverPromise?: Promise<CoverArt | null>;
}

interface RetainedTorrent {
	infoHash: string;
	torrent: Torrent;
	dbId: number | null;
	magnet: string;
	title: string;
	files: Set<string>;
	retainedAt: number;
}

type GuardedWire = TorrentWire & { __uploadGuard?: true };

export interface LocalEngineOptions {
	settings?: SettingsStore;
	shell?: "electrobun" | "standalone";
	client?: WebTorrent;
}

/**
 * Whether WebTorrent can safely enable uTP (`utp-native`).
 * Bun's POSIX N-API layer does not implement libuv's `uv_udp_init` yet
 * (oven-sh/bun#18546), causing an immediate abort when `utp-native` opens a
 * UDP socket on Linux/macOS. TCP, DHT, PEX and trackers remain enabled.
 */
export function supportsNativeUtp(
	platform: NodeJS.Platform = process.platform,
	isBun = typeof Bun !== "undefined",
): boolean {
	return !isBun || platform === "win32";
}

function toNullableInt(value: unknown): number | null {
	if (value === null || value === undefined || value === "") return null;
	const num = parseInt(String(value), 10);
	return Number.isInteger(num) ? num : null;
}

function waitForTorrentReady(torrent: Torrent, timeoutMs: number): Promise<void> {
	if (torrent.ready) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error(`Timeout waiting for metadata (${timeoutMs / 1000}s)`));
		}, timeoutMs);
		torrent.once("ready", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

function readStreamToBuffer(stream: NodeJS.ReadableStream, timeoutMs: number): Promise<Buffer | null> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		const timer = setTimeout(() => {
			try {
				(stream as unknown as { destroy?: () => void }).destroy?.();
			} catch {}
			resolve(null);
		}, timeoutMs);
		stream.on("data", (chunk: Buffer) => chunks.push(chunk));
		stream.on("end", () => {
			clearTimeout(timer);
			resolve(Buffer.concat(chunks));
		});
		stream.on("error", () => {
			clearTimeout(timer);
			resolve(null);
		});
	});
}

/**
 * In-memory BitTorrent streaming engine. Holds no database and never talks to
 * the VDS: the web UI feeds it candidate releases and syncs its events back.
 */
export class LocalP2PEngine {
	readonly client: WebTorrent;
	readonly shell: "electrobun" | "standalone";
	private readonly settings: SettingsStore;
	private seeding: SeedingConfig;
	private readonly startedAt = Date.now();

	currentSlot: EngineSlot | null = null;
	nextSlot: EngineSlot | null = null;
	private readonly retiredSlots = new Map<number, EngineSlot>();
	private readonly allSlots = new Map<number, EngineSlot>();
	private readonly retireTimers = new Set<ReturnType<typeof setTimeout>>();
	private readonly seedCache = new Map<string, RetainedTorrent>();
	/** Files played from a torrent that is still active, keyed by info hash. */
	private readonly playedFiles = new Map<string, Set<string>>();
	private readonly coverCache = new Map<string, CoverArt>();
	/** Random per-launch base so remote devices never mistake a new slot for a cached one. */
	private slotCounter = Math.floor(Math.random() * 1_000_000) * 1000;

	private candidateQueue: ReleaseRef[] = [];
	private readonly releaseFilesPlayed = new Set<string>();
	private releaseFilesPlayedKey: string | null = null;
	/** Shuffle off: releases play track by track, in order. */
	shuffleMode: ShuffleMode = "sequential";
	loopMode: LoopMode = "off";

	/**
	 * Bumped whenever the upcoming track stops being valid (station retuned,
	 * shuffle changed, another release chosen). A prefetch started under an
	 * older epoch is retired when it lands instead of becoming "next".
	 */
	private queueEpoch = 0;
	private prefetch: { epoch: number; promise: Promise<EngineSlot | null> } | null = null;
	private loadingCurrentPromise: Promise<EngineSlot | null> | null = null;
	private playback: { report: PlaybackReport; at: number } | null = null;
	isDestroyed = false;
	lastError: string | null = null;

	private readonly deadReleaseIds = new Set<number>();
	private readonly discoveredFiles = new Map<number, AudioFileEntry[]>();
	private activeDevice: { id: string; name: string; since: number } | null = null;
	private readonly archivedTotals = { uploaded: 0, received: 0 };
	private readonly policyTimer: ReturnType<typeof setInterval>;

	constructor(options: LocalEngineOptions = {}) {
		this.shell = options.shell ?? "standalone";
		this.settings = options.settings ?? new SettingsStore(null);
		this.seeding = this.settings.get().seeding;
		this.client =
			options.client ??
			new WebTorrent({
				torrentPort: 0,
				dhtPort: 0,
				dht: true,
				utp: supportsNativeUtp(),
			});

		this.client.on("error", (err: Error) => {
			console.error("[Local WebTorrent Error]", err.message);
		});

		this.policyTimer = setInterval(() => this.refreshUploadPolicies(), UPLOAD_POLICY_INTERVAL_MS);
		this.policyTimer.unref?.();
	}

	// ==================== Candidates & playback modes ====================

	normalizeRelease(raw: unknown): ReleaseRef | null {
		if (typeof raw !== "object" || raw === null) return null;
		const r = raw as Record<string, unknown>;
		if (typeof r.magnet !== "string" || !r.magnet.startsWith("magnet:?")) return null;
		const year = toNullableInt(r.year);
		return {
			id: toNullableInt(r.id),
			title: typeof r.title === "string" && r.title.trim() ? r.title : "Unknown Release",
			magnet: r.magnet,
			genre: typeof r.genre === "string" ? r.genre : null,
			year,
			year_start: toNullableInt(r.year_start) ?? year,
			year_end: toNullableInt(r.year_end) ?? year,
		};
	}

	private releaseKey(release: { id: number | null; magnet: string }): string {
		return release.id ? `id:${release.id}` : `m:${release.magnet}`;
	}

	enqueueCandidates(
		releases: unknown,
		options: { replace?: boolean; shuffleMode?: unknown; loopMode?: unknown } = {},
	): EngineStatus {
		if (this.isDestroyed) return this.getStatus();

		if (isShuffleMode(options.shuffleMode)) this.shuffleMode = options.shuffleMode;
		if (isLoopMode(options.loopMode)) this.loopMode = options.loopMode;

		if (options.replace) {
			this.candidateQueue = [];
			this.invalidateNext();
		}

		const existingKeys = new Set(this.candidateQueue.map((r) => this.releaseKey(r)));
		if (this.currentSlot) existingKeys.add(this.releaseKey(this.currentSlot.release));
		if (this.nextSlot) existingKeys.add(this.releaseKey(this.nextSlot.release));

		if (Array.isArray(releases)) {
			for (const item of releases) {
				const clean = this.normalizeRelease(item);
				if (!clean) continue;
				const key = this.releaseKey(clean);
				if (!existingKeys.has(key)) {
					existingKeys.add(key);
					this.candidateQueue.push(clean);
				}
			}
		}

		if (!this.currentSlot && !this.loadingCurrentPromise && this.candidateQueue.length > 0) {
			this.ensureCurrentSlot().catch((err: Error) => {
				this.lastError = err.message;
				console.warn("[Local Engine] Initial slot load failed:", err.message);
			});
		} else if (this.currentSlot && !options.replace) {
			// A replaced queue (new station, ban) is followed by a move to another release.
			this.prefetchNext();
		}

		return this.getStatus();
	}

	setPlaybackModes(modes: { shuffleMode?: unknown; loopMode?: unknown } = {}): EngineStatus {
		let shuffleChanged = false;
		if (isShuffleMode(modes.shuffleMode) && this.shuffleMode !== modes.shuffleMode) {
			this.shuffleMode = modes.shuffleMode;
			shuffleChanged = true;
		}
		const releaseLoopBefore = this.loopMode === "release";
		if (isLoopMode(modes.loopMode)) this.loopMode = modes.loopMode;
		const releaseLoopToggled = releaseLoopBefore !== (this.loopMode === "release");

		// The prefetched track was picked under the old rules (a shuffle change, or
		// release-loop deciding what follows the last track).
		if (shuffleChanged && this.shuffleMode === "release_shuffle") {
			this.releaseFilesPlayed.clear();
			this.releaseFilesPlayedKey = this.currentSlot ? this.releaseKey(this.currentSlot.release) : null;
			if (this.currentSlot?.filePath) this.releaseFilesPlayed.add(this.currentSlot.filePath);
		}
		if (shuffleChanged || (releaseLoopToggled && this.shuffleMode !== "radio")) {
			this.invalidateNext();
			this.prefetchNext();
		}
		return this.getStatus();
	}

	claimPlayback(input: { deviceId?: unknown; deviceName?: unknown } = {}): EngineStatus {
		const id = typeof input.deviceId === "string" ? input.deviceId.slice(0, 80) : "";
		if (id) {
			const name = typeof input.deviceName === "string" ? input.deviceName.slice(0, 80) : "Unknown device";
			const handover = this.activeDevice?.id !== id;
			this.activeDevice = { id, name, since: Date.now() };
			// The newcomer resumes at the account's playhead. Hand the report over at once so the
			// other devices follow it, instead of mistaking the old report for their own until
			// the newcomer's first report arrives.
			const pb = this.playback;
			if (handover && pb) {
				const elapsed = pb.report.playing ? Math.min(Date.now() - pb.at, PLAYBACK_REPORT_STALE_MS) / 1000 : 0;
				const { duration } = pb.report;
				const position = duration > 0 ? Math.min(pb.report.position + elapsed, duration) : pb.report.position + elapsed;
				this.playback = { report: { ...pb.report, deviceId: id, deviceName: name, position }, at: Date.now() };
			}
		}
		return this.getStatus();
	}

	/**
	 * Moves the shared playhead. Only the device that holds playback may do so,
	 * so a late report from a device that just lost it cannot rewind the others.
	 */
	reportPlayback(input: unknown): { ok: true } {
		const r = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
		const deviceId = typeof r.deviceId === "string" ? r.deviceId.slice(0, 80) : "";
		const slotId = toNullableInt(r.slotId);
		const position = Number(r.position);
		const duration = Number(r.duration);
		if (!deviceId || !slotId || !Number.isFinite(position) || position < 0) return { ok: true };
		if (this.activeDevice && this.activeDevice.id !== deviceId) return { ok: true };
		this.playback = {
			report: {
				deviceId,
				deviceName: typeof r.deviceName === "string" ? r.deviceName.slice(0, 80) : undefined,
				slotId,
				position,
				duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
				playing: r.playing === true,
			},
			at: Date.now(),
		};
		return { ok: true };
	}

	private playbackSnapshot(slot: EngineSlot | null): PlaybackSnapshot | null {
		const pb = this.playback;
		if (!slot || !pb || pb.report.slotId !== slot.id) return null;
		const ageMs = Date.now() - pb.at;
		const fresh = ageMs < PLAYBACK_REPORT_STALE_MS;
		const { duration } = pb.report;
		let position = pb.report.playing ? pb.report.position + Math.min(ageMs, PLAYBACK_REPORT_STALE_MS) / 1000 : pb.report.position;
		if (duration > 0) position = Math.min(position, duration);
		const deviceId = pb.report.deviceId;
		return {
			slotId: slot.id,
			position,
			duration,
			playing: pb.report.playing && fresh && (duration <= 0 || position < duration),
			deviceId,
			deviceName: pb.report.deviceName ?? (this.activeDevice?.id === deviceId ? this.activeDevice.name : null),
			ageMs,
		};
	}

	/** Drops the prefetched track and any prefetch still in flight. */
	private invalidateNext() {
		this.queueEpoch++;
		if (this.nextSlot) {
			this.retireSlot(this.nextSlot);
			this.nextSlot = null;
		}
	}

	// ==================== Slot lifecycle ====================

	async ensureCurrentSlot(): Promise<EngineSlot | null> {
		if (this.currentSlot) return this.currentSlot;
		if (this.loadingCurrentPromise) return await this.loadingCurrentPromise;

		this.loadingCurrentPromise = (async () => {
			try {
				const slot = await this.prepareNextSlot(1, "full");
				if (!slot) return this.currentSlot;
				if (this.currentSlot && this.currentSlot !== slot) {
					// Something else became current meanwhile (e.g. an explicit play).
					this.retireSlot(slot);
					return this.currentSlot;
				}
				this.makeCurrent(slot);
				this.prefetchNext();
				return slot;
			} finally {
				this.loadingCurrentPromise = null;
			}
		})();

		return await this.loadingCurrentPromise;
	}

	/** Promotes a slot to "playing": its whole file is now wanted from the swarm. */
	private makeCurrent(slot: EngineSlot) {
		this.currentSlot = slot;
		this.lastError = null;
		const key = this.releaseKey(slot.release);
		if (this.releaseFilesPlayedKey !== key) {
			this.releaseFilesPlayed.clear();
			this.releaseFilesPlayedKey = key;
		}
		if (slot.filePath) this.releaseFilesPlayed.add(slot.filePath);
		this.selectFile(slot.torrent, slot.file, "full");
		this.refreshUploadPolicies();
	}

	prefetchNext() {
		if (this.isDestroyed || this.nextSlot || !this.currentSlot) return;
		const epoch = this.queueEpoch;
		if (this.prefetch?.epoch === epoch) return;
		if (this.shuffleMode === "radio" && this.candidateQueue.length === 0) return;

		const promise = this.prepareNextSlot(1, "head");
		this.prefetch = { epoch, promise };
		promise
			.then((slot) => {
				if (this.isDestroyed || !slot) return;
				if (epoch !== this.queueEpoch || this.nextSlot || !this.currentSlot) {
					this.retireSlot(slot);
					return;
				}
				this.nextSlot = slot;
				this.refreshUploadPolicies();
				console.log(`[Local Prefetch Ready] ${slot.title} -> ${slot.filePath}`);
			})
			.catch((err: Error) => {
				console.warn("[Local Prefetch Skipped]", err.message);
			})
			.finally(() => {
				if (this.prefetch?.promise === promise) this.prefetch = null;
				// The queue changed while this one ran: prefetch for the new state.
				if (epoch !== this.queueEpoch) this.prefetchNext();
			});
	}

	async skip(): Promise<EngineStatus> {
		// A prefetch already underway is the track the listener expects next.
		if (!this.nextSlot && this.prefetch?.epoch === this.queueEpoch) {
			await this.prefetch.promise.catch(() => null);
		}

		if (this.currentSlot) {
			this.retireSlot(this.currentSlot);
			this.currentSlot = null;
		}

		if (this.nextSlot) {
			const next = this.nextSlot;
			this.nextSlot = null;
			this.makeCurrent(next);
			this.prefetchNext();
			return this.getStatus();
		}

		await this.ensureCurrentSlot();
		return this.getStatus();
	}

	/** Leaves the current release for the next one in the queue, whatever the shuffle mode. */
	async skipRelease(): Promise<EngineStatus> {
		const current = this.currentSlot;
		const next = this.nextSlot;
		const nextIsOtherRelease = Boolean(
			current && next && this.releaseKey(next.release) !== this.releaseKey(current.release),
		);
		if (nextIsOtherRelease) return await this.skip();

		this.invalidateNext();
		if (current) {
			this.retireSlot(current);
			this.currentSlot = null;
		}
		this.releaseFilesPlayed.clear();
		this.releaseFilesPlayedKey = null;
		await this.ensureCurrentSlot();
		return this.getStatus();
	}

	async playReleaseTrack(input: { release?: unknown; filename?: unknown } = {}): Promise<EngineStatus> {
		const cleanRelease = this.normalizeRelease(input.release);
		if (!cleanRelease) throw new Error("Missing or invalid release magnet");
		const filename = typeof input.filename === "string" && input.filename ? input.filename : null;

		this.invalidateNext();

		const oldSlot = this.currentSlot;
		const isSameTorrent = Boolean(
			oldSlot &&
				!oldSlot.torrent.destroyed &&
				((cleanRelease.id && oldSlot.dbId === cleanRelease.id) || oldSlot.rawMagnet === cleanRelease.magnet),
		);

		if (!isSameTorrent && oldSlot) {
			this.retireSlot(oldSlot);
			this.currentSlot = null;
			this.releaseFilesPlayed.clear();
			this.releaseFilesPlayedKey = null;
		}

		const newSlot = await this.loadTorrentTrack(cleanRelease, { preferredFilename: filename }, "full");
		if (!newSlot) throw new Error("Could not select track in release");

		if (isSameTorrent && oldSlot && oldSlot !== newSlot) {
			this.retireSlot(oldSlot);
		}
		// A queued load may have filled the empty current slot while this one ran.
		const interim = this.currentSlot;
		if (interim && interim !== newSlot && interim !== oldSlot) this.retireSlot(interim);

		this.makeCurrent(newSlot);
		this.prefetchNext();
		return this.getStatus();
	}

	private async prepareNextSlot(attempt: number, scope: SelectionScope): Promise<EngineSlot | null> {
		if (this.isDestroyed) throw new Error("Engine destroyed");
		if (attempt > 30) throw new Error("Exceeded max consecutive dead torrent retries");

		const shuffleMode = this.shuffleMode;
		const current = this.currentSlot;

		if (shuffleMode === "sequential" && current?.release && (current.filePath || current.filename)) {
			try {
				const slot = await this.loadTorrentTrack(
					current.release,
					{ currentFilename: current.filePath || current.filename, shuffleMode: "sequential", loopMode: this.loopMode },
					scope,
				);
				if (slot) return slot;
			} catch (err) {
				console.warn("[Local Sequential Load Failed]", (err as Error).message);
			}
		}

		if (shuffleMode === "release_shuffle" && current?.release) {
			try {
				const slot = await this.loadTorrentTrack(
					current.release,
					{
						avoidFiles: this.releaseFilesPlayed,
						shuffleMode: "release_shuffle",
						loopMode: this.loopMode,
						onResetPlayed: () => this.releaseFilesPlayed.clear(),
					},
					scope,
				);
				if (slot) return slot;
			} catch (err) {
				console.warn("[Local Release Shuffle Failed]", (err as Error).message);
			}
		}

		const candidate = this.candidateQueue.shift();
		if (!candidate) throw new Error("Waiting for candidate releases from catalog");

		try {
			return await this.loadTorrentTrack(candidate, { shuffleMode, loopMode: this.loopMode }, scope);
		} catch (err) {
			console.warn(`[Local Dead/Skipped] "${candidate.title}" (${(err as Error).message})`);
			if (candidate.id) this.deadReleaseIds.add(candidate.id);
			if (this.candidateQueue.length === 0) throw err;
			return await this.prepareNextSlot(attempt + 1, scope);
		}
	}

	private matchesRelease(release: ReleaseRef, dbId: number | null, magnet: string): boolean {
		return Boolean((release.id && dbId === release.id) || magnet === release.magnet);
	}

	/** Finds a live torrent for the release among active slots and the seeding cache. */
	private findReusableTorrent(release: ReleaseRef, claim: boolean): Torrent | null {
		for (const slot of [this.currentSlot, this.nextSlot]) {
			if (!slot || slot.torrent.destroyed) continue;
			if (this.matchesRelease(release, slot.dbId, slot.rawMagnet)) return slot.torrent;
		}
		for (const entry of this.seedCache.values()) {
			if (entry.torrent.destroyed) continue;
			if (this.matchesRelease(release, entry.dbId, entry.magnet)) {
				if (claim) this.seedCache.delete(entry.infoHash);
				return entry.torrent;
			}
		}
		return null;
	}

	private findSlotByTorrent(torrent: Torrent): EngineSlot | null {
		for (const slot of this.allSlots.values()) {
			if (slot.torrent === torrent) return slot;
		}
		return null;
	}

	private createSlot(release: ReleaseRef, torrent: Torrent, file: TorrentFile): EngineSlot {
		const parsed = parseTrackFilename(file.name, release.title);
		const slot: EngineSlot = {
			id: ++this.slotCounter,
			dbId: release.id,
			release,
			rawMagnet: release.magnet,
			title: release.title,
			releaseTitle: release.title,
			trackTitle: parsed.title,
			trackArtist: parsed.artist,
			genre: release.genre ?? null,
			year: release.year ?? null,
			year_start: release.year_start ?? release.year ?? null,
			year_end: release.year_end ?? release.year ?? null,
			torrent,
			file,
			filename: file.name,
			filePath: trackFileKey(file),
		};
		this.allSlots.set(slot.id, slot);
		this.extractCover(slot).catch(() => {});
		return slot;
	}

	/**
	 * Marks what the swarm should deliver for a slot. The playing file is wanted
	 * whole; a prefetched one too unless it is a long mix, where only its head is
	 * fetched until it actually starts. The first pieces always come first.
	 */
	private selectFile(torrent: Torrent, file: TorrentFile, scope: SelectionScope) {
		if (torrent.destroyed || file._startPiece === undefined || file._endPiece === undefined) {
			if (!torrent.destroyed) file.select();
			return;
		}
		if (scope === "full" || file.length <= NEXT_FULL_PREFETCH_MAX_BYTES) {
			file.select();
		} else {
			const headPieces = Math.max(1, Math.ceil(NEXT_HEAD_PREFETCH_BYTES / torrent.pieceLength));
			torrent.select(file._startPiece, Math.min(file._endPiece, file._startPiece + headPieces - 1));
		}
		const headerEnd = Math.min(file._startPiece + 2, file._endPiece);
		torrent.select(file._startPiece, headerEnd, 1);
	}

	/** Stops fetching a slot's file (open streams keep their own selection) without disturbing others. */
	private deselectFile(slot: EngineSlot) {
		const torrent = slot.torrent;
		if (torrent.destroyed) return;
		try {
			slot.file.deselect();
		} catch {}
		// Files of one release can share boundary pieces: re-assert the live slots on this torrent.
		if (this.currentSlot && this.currentSlot !== slot && this.currentSlot.torrent === torrent) {
			this.selectFile(torrent, this.currentSlot.file, "full");
		}
		if (this.nextSlot && this.nextSlot !== slot && this.nextSlot.torrent === torrent) {
			this.selectFile(torrent, this.nextSlot.file, "head");
		}
	}

	private async loadTorrentTrack(
		release: ReleaseRef,
		options: PickOptions,
		scope: SelectionScope,
	): Promise<EngineSlot | null> {
		let torrent = this.findReusableTorrent(release, true);
		if (!torrent) {
			const existing = await this.client.get(enhanceMagnet(release.magnet));
			if (existing && !existing.destroyed) {
				this.seedCache.delete(existing.infoHash);
				torrent = existing;
			}
		}

		if (torrent) {
			await waitForTorrentReady(torrent, METADATA_TIMEOUT_MS);
			const candidates = torrent.files.filter(isPlayableAudio);
			if (candidates.length === 0) return null;
			const picked = pickTrackFromCandidates(candidates, options);
			if (!picked) return null;
			this.selectFile(torrent, picked, scope);
			this.attachUploadGuard(torrent);
			return this.createSlot(release, torrent, picked);
		}

		return await this.addTorrentAndPick(release, options, scope);
	}

	private addTorrentAndPick(release: ReleaseRef, options: PickOptions, scope: SelectionScope): Promise<EngineSlot | null> {
		const magnet = enhanceMagnet(release.magnet);
		return new Promise((resolve, reject) => {
			let settled = false;
			let metadataTimer: ReturnType<typeof setTimeout> | null = null;
			let dataTimer: ReturnType<typeof setTimeout> | null = null;

			const torrent = this.client.add(magnet, {
				store: MemoryChunkStore,
				deselect: true,
				uploads: this.seeding.mode === "disabled" ? 0 : UPLOAD_SLOTS,
			});
			this.attachUploadGuard(torrent);

			const clearTimers = () => {
				if (metadataTimer) clearTimeout(metadataTimer);
				if (dataTimer) clearTimeout(dataTimer);
			};

			const failAndCleanup = (reason: string) => {
				if (settled) return;
				settled = true;
				clearTimers();
				this.destroyTorrent(torrent);
				reject(new Error(reason));
			};

			metadataTimer = setTimeout(() => {
				failAndCleanup(`Timeout waiting for metadata (${METADATA_TIMEOUT_MS / 1000}s)`);
			}, METADATA_TIMEOUT_MS);

			torrent.on("error", (err: Error) => failAndCleanup(err.message));

			torrent.once("ready", () => {
				if (settled) return;
				if (metadataTimer) clearTimeout(metadataTimer);

				if (torrent.pieces.length > 0) {
					torrent.deselect(0, torrent.pieces.length - 1, false);
				}

				const candidates = torrent.files.filter(isPlayableAudio);
				if (candidates.length === 0) {
					failAndCleanup("No valid audio tracks under 500MB");
					return;
				}

				if (release.id) {
					this.discoveredFiles.set(
						release.id,
						candidates.map((f) => ({ name: f.name, path: f.path, length: f.length })),
					);
				}

				const selectedFile = pickTrackFromCandidates(candidates, options);
				if (!selectedFile) {
					settled = true;
					clearTimers();
					if (!this.isTorrentInUse(torrent)) this.destroyTorrent(torrent);
					resolve(null);
					return;
				}

				this.selectFile(torrent, selectedFile, scope);
				const slot = this.createSlot(release, torrent, selectedFile);

				if (selectedFile.downloaded > 0) {
					settled = true;
					resolve(slot);
					return;
				}

				dataTimer = setTimeout(() => {
					this.allSlots.delete(slot.id);
					failAndCleanup(`Timeout waiting for first file data (${FIRST_FILE_DATA_TIMEOUT_MS / 1000}s)`);
				}, FIRST_FILE_DATA_TIMEOUT_MS);

				const onDownload = () => {
					if (settled) return;
					settled = true;
					clearTimers();
					torrent.removeListener("download", onDownload);
					resolve(slot);
				};
				torrent.on("download", onDownload);
			});
		});
	}

	isTorrentInUse(torrent: Torrent | null | undefined): boolean {
		if (!torrent) return false;
		return this.currentSlot?.torrent === torrent || this.nextSlot?.torrent === torrent;
	}

	/**
	 * Moves a slot out of rotation. Nothing more is fetched for it, but streams
	 * already open (a device finishing the old track) stay served for a grace period.
	 */
	private retireSlot(slot: EngineSlot) {
		if (this.retiredSlots.has(slot.id)) return;
		this.deselectFile(slot);
		this.retiredSlots.set(slot.id, slot);
		const timer = setTimeout(() => {
			this.retireTimers.delete(timer);
			this.retiredSlots.delete(slot.id);
			this.allSlots.delete(slot.id);
			this.releaseTorrent(slot);
		}, RETIRE_GRACE_MS);
		timer.unref?.();
		this.retireTimers.add(timer);
	}

	private retentionEnabled(): boolean {
		return this.seeding.mode === "last_n" || this.seeding.mode === "max_bytes";
	}

	private releaseTorrent(slot: EngineSlot) {
		const torrent = slot.torrent;
		if (torrent.destroyed) return;
		const played = this.playedFiles.get(torrent.infoHash) ?? new Set<string>();
		played.add(slot.filePath);
		this.playedFiles.set(torrent.infoHash, played);

		if (this.isTorrentInUse(torrent)) return;
		for (const other of this.retiredSlots.values()) {
			if (other.torrent === torrent) return;
		}
		this.playedFiles.delete(torrent.infoHash);

		if (this.retentionEnabled()) {
			const existing = this.seedCache.get(torrent.infoHash);
			if (existing) {
				for (const name of played) existing.files.add(name);
				existing.retainedAt = Date.now();
				this.seedCache.delete(torrent.infoHash);
				this.seedCache.set(torrent.infoHash, existing);
			} else {
				this.seedCache.set(torrent.infoHash, {
					infoHash: torrent.infoHash,
					torrent,
					dbId: slot.dbId,
					magnet: slot.rawMagnet,
					title: slot.title,
					files: new Set(played),
					retainedAt: Date.now(),
				});
			}
			// Stop fetching new pieces but keep everything already downloaded for seeding.
			if (torrent.pieces.length > 0) torrent.deselect(0, torrent.pieces.length - 1, false);
			for (const file of torrent.files) file.deselect();
			this.enforceSeedLimits();
			this.applyUploadPolicy(torrent);
			return;
		}

		if (!this.seedCache.has(torrent.infoHash)) this.destroyTorrent(torrent);
	}

	private destroyTorrent(torrent: Torrent) {
		this.seedCache.delete(torrent.infoHash);
		this.playedFiles.delete(torrent.infoHash);
		if (torrent.destroyed) return;
		this.archivedTotals.uploaded += torrent.uploaded || 0;
		this.archivedTotals.received += torrent.received || 0;
		torrent.destroy({ destroyStore: true }, () => {});
	}

	private cachedFileCount(): number {
		let count = 0;
		for (const entry of this.seedCache.values()) count += entry.files.size;
		return count;
	}

	private cacheBytes(): number {
		let total = 0;
		for (const entry of this.seedCache.values()) {
			if (!entry.torrent.destroyed) total += entry.torrent.downloaded || 0;
		}
		return total;
	}

	private evictOldest(): boolean {
		for (const entry of this.seedCache.values()) {
			if (this.isTorrentInUse(entry.torrent)) continue;
			this.destroyTorrent(entry.torrent);
			return true;
		}
		return false;
	}

	private enforceSeedLimits() {
		for (const [hash, entry] of this.seedCache) {
			if (entry.torrent.destroyed) this.seedCache.delete(hash);
		}
		if (!this.retentionEnabled()) {
			for (const entry of [...this.seedCache.values()]) {
				if (!this.isTorrentInUse(entry.torrent)) this.destroyTorrent(entry.torrent);
			}
			this.seedCache.clear();
			return;
		}
		if (this.seeding.mode === "last_n") {
			while (this.cachedFileCount() > this.seeding.maxFiles && this.evictOldest()) {}
		} else {
			while (this.cacheBytes() > this.seeding.maxBytes && this.evictOldest()) {}
		}
	}

	// ==================== Upload / seeding policy ====================

	private isUploadAllowed(torrent: Torrent): boolean {
		switch (this.seeding.mode) {
			case "disabled":
				return false;
			case "current":
				return this.currentSlot?.torrent === torrent;
			default:
				return true;
		}
	}

	private guardWire(torrent: Torrent, wire: GuardedWire) {
		if (wire.__uploadGuard) return;
		wire.__uploadGuard = true;
		const originalUnchoke = wire.unchoke.bind(wire);
		wire.unchoke = () => {
			if (this.isUploadAllowed(torrent)) originalUnchoke();
		};
		if (!this.isUploadAllowed(torrent) && !wire.amChoking) wire.choke();
	}

	private attachUploadGuard(torrent: Torrent) {
		const marked = torrent as Torrent & { __uploadGuard?: true };
		if (marked.__uploadGuard) return;
		marked.__uploadGuard = true;
		for (const wire of torrent.wires) this.guardWire(torrent, wire);
		torrent.on("wire", (wire: TorrentWire) => this.guardWire(torrent, wire));
	}

	private applyUploadPolicy(torrent: Torrent) {
		if (torrent.destroyed) return;
		const allowed = this.isUploadAllowed(torrent);
		torrent._rechokeNumSlots = allowed ? UPLOAD_SLOTS : 0;
		if (!allowed) {
			for (const wire of torrent.wires) {
				if (!wire.amChoking) wire.choke();
			}
		}
	}

	refreshUploadPolicies() {
		for (const torrent of this.client.torrents) this.applyUploadPolicy(torrent);
	}

	getSeedingConfig(): SeedingConfig {
		return { ...this.seeding };
	}

	setSeedingConfig(input: unknown): SeedingStats {
		this.seeding = sanitizeSeedingConfig(input, this.seeding);
		this.settings.update({ seeding: this.seeding });
		this.enforceSeedLimits();
		this.refreshUploadPolicies();
		return this.getSeedingStats();
	}

	clearSeedCache(): SeedingStats {
		for (const entry of [...this.seedCache.values()]) {
			if (!this.isTorrentInUse(entry.torrent)) this.destroyTorrent(entry.torrent);
		}
		this.seedCache.clear();
		return this.getSeedingStats();
	}

	removeCachedTorrent(infoHash: string): SeedingStats {
		const entry = this.seedCache.get(infoHash);
		if (entry && !this.isTorrentInUse(entry.torrent)) this.destroyTorrent(entry.torrent);
		this.seedCache.delete(infoHash);
		return this.getSeedingStats();
	}

	// ==================== Streams, files & covers ====================

	getSlotForStream(slotId: unknown = null, options: { strict?: boolean } = {}): EngineSlot | null {
		const idNum = toNullableInt(slotId);
		if (idNum) {
			if (this.currentSlot?.id === idNum) return this.currentSlot;
			if (this.nextSlot?.id === idNum) return this.nextSlot;
			const retired = this.retiredSlots.get(idNum) ?? this.allSlots.get(idNum);
			if (retired) return retired;
			if (options.strict) return null;
		}
		return options.strict ? null : this.currentSlot;
	}

	private listAudio(torrent: Torrent, playingPath?: string): AudioFileEntry[] {
		const normalizedPlaying = playingPath ? normalizeFilePath(playingPath) : undefined;
		return sortFileEntries(
			torrent.files.filter(isPlayableAudio).map((f) => ({
				name: f.name,
				path: f.path,
				length: f.length,
				...(normalizedPlaying !== undefined ? { isPlaying: trackFileKey(f) === normalizedPlaying } : {}),
			})),
		);
	}

	getCurrentFiles(): ReleaseFilesPayload {
		const slot = this.currentSlot;
		if (!slot) return { id: null, title: null, magnet: null, files: [] };
		return {
			id: slot.dbId,
			title: slot.title,
			magnet: slot.rawMagnet,
			files: slot.torrent.files ? this.listAudio(slot.torrent, slot.filePath) : [],
		};
	}

	async inspectRelease(input: { release?: unknown } = {}): Promise<ReleaseFilesPayload> {
		const clean = this.normalizeRelease(input.release);
		if (!clean) throw new Error("Invalid release magnet");

		const remember = (files: AudioFileEntry[]): ReleaseFilesPayload => {
			if (clean.id && files.length > 0) this.discoveredFiles.set(clean.id, files);
			return { id: clean.id, title: clean.title, magnet: clean.magnet, files };
		};

		const active = this.findReusableTorrent(clean, false);
		if (active?.ready && active.files.length > 0) return remember(this.listAudio(active));

		if (clean.id && this.discoveredFiles.has(clean.id)) {
			return { id: clean.id, title: clean.title, magnet: clean.magnet, files: this.discoveredFiles.get(clean.id) ?? [] };
		}

		const magnet = enhanceMagnet(clean.magnet);
		const existing = await this.client.get(magnet);
		if (existing && !existing.destroyed) {
			await waitForTorrentReady(existing, METADATA_TIMEOUT_MS);
			return remember(this.listAudio(existing));
		}

		return await new Promise((resolve, reject) => {
			let done = false;
			const torrent = this.client.add(magnet, { store: MemoryChunkStore, deselect: true, uploads: 0 });
			const timer = setTimeout(() => {
				if (done) return;
				done = true;
				if (!this.isTorrentInUse(torrent)) this.destroyTorrent(torrent);
				reject(new Error("Timeout fetching release tracklist from BitTorrent swarm"));
			}, METADATA_TIMEOUT_MS);

			torrent.once("ready", () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				const files = this.listAudio(torrent);
				if (!this.isTorrentInUse(torrent)) this.destroyTorrent(torrent);
				resolve(remember(files));
			});

			torrent.on("error", (err: Error) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	private setCoverCache(key: string, result: CoverArt) {
		if (this.coverCache.size >= COVER_CACHE_LIMIT) {
			const oldest = this.coverCache.keys().next().value;
			if (oldest !== undefined) this.coverCache.delete(oldest);
		}
		this.coverCache.set(key, result);
	}

	private getCoverCache(key: string): CoverArt | null {
		const result = this.coverCache.get(key);
		if (!result) return null;
		this.coverCache.delete(key);
		this.coverCache.set(key, result);
		return result;
	}

	async getCoverArt(torrentId: unknown, slotId: unknown = null, folder: unknown = null): Promise<CoverArt | null> {
		const tId = toNullableInt(torrentId) ?? 0;
		const sId = toNullableInt(slotId) ?? 0;
		if (!tId && !sId) return null;

		const keyPrefix = tId ? String(tId) : `slot_${sId}`;
		const cleanFolder = typeof folder === "string" ? folder.replace(/\\/g, "/").toLowerCase() : "";
		const folderKey = cleanFolder && cleanFolder !== "." ? `${keyPrefix}:${cleanFolder}` : `${keyPrefix}:root`;

		const cached =
			this.getCoverCache(folderKey) ?? this.getCoverCache(`${keyPrefix}:root`) ?? this.getCoverCache(keyPrefix);
		if (cached) return cached;

		let slot = sId ? (this.allSlots.get(sId) ?? null) : null;
		if (!slot && tId) {
			for (const candidate of this.allSlots.values()) {
				if (candidate.dbId === tId && !candidate.torrent.destroyed) {
					slot = candidate;
					break;
				}
			}
		}
		if (!slot) return null;

		if (!slot.torrent.ready) {
			await waitForTorrentReady(slot.torrent, 4000).catch(() => {});
		}
		return await this.extractCover(slot);
	}

	private extractCover(slot: EngineSlot): Promise<CoverArt | null> {
		if (slot.coverPromise) return slot.coverPromise;

		slot.coverPromise = (async (): Promise<CoverArt | null> => {
			const keyPrefix = slot.dbId ? String(slot.dbId) : `slot_${slot.id}`;
			const currentTrackPath = slot.file.path || slot.file.name || "";
			const trackDir = normalizeDir(currentTrackPath).toLowerCase();
			const folderKey = trackDir && trackDir !== "." ? `${keyPrefix}:${trackDir}` : `${keyPrefix}:root`;

			const cached =
				this.getCoverCache(folderKey) ?? this.getCoverCache(`${keyPrefix}:root`) ?? this.getCoverCache(keyPrefix);
			if (cached) return cached;

			const imageFiles = (slot.torrent.files ?? []).filter((f) => {
				const ext = path.extname(f.name).toLowerCase();
				return IMAGE_EXTS.has(ext) && f.length > 0 && f.length < 15 * 1024 * 1024;
			});

			const best = imageFiles
				.map((file) => ({ file, score: scoreCoverFile(file, trackDir) }))
				.sort((a, b) => b.score - a.score)[0];

			if (best && best.score > -150) {
				try {
					best.file.select();
					const buffer = await readStreamToBuffer(best.file.createReadStream(), 6000);
					if (buffer && buffer.length > 0) {
						const ext = path.extname(best.file.name).toLowerCase();
						const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
						const result: CoverArt = { mime, buffer };
						this.setCoverCache(folderKey, result);
						this.setCoverCache(`${keyPrefix}:root`, result);
						this.setCoverCache(keyPrefix, result);
						return result;
					}
				} catch {}
			}

			try {
				slot.file.select();
				const stream = slot.file.createReadStream({
					start: 0,
					end: Math.min(slot.file.length - 1, 3 * 1024 * 1024),
				});
				const metadata = await Promise.race([
					mm.parseStream(
						stream,
						{
							mimeType: slot.file.name.toLowerCase().endsWith(".flac") ? "audio/flac" : "audio/mpeg",
							size: slot.file.length,
						},
						{ duration: false, skipPostHeaders: true },
					),
					new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
				]);

				const common = metadata.common;
				if (common.title) slot.trackTitle = cleanFilenameDate(common.title);
				if (common.artist) {
					slot.trackArtist = common.artist;
				} else if (common.title) {
					const parsed = parseTrackFilename(common.title, slot.trackArtist);
					if (parsed.artist && parsed.title !== common.title) {
						slot.trackArtist = parsed.artist;
						slot.trackTitle = parsed.title;
					}
				}

				const pic = common.picture?.[0];
				if (pic) {
					const result: CoverArt = { mime: pic.format || "image/jpeg", buffer: Buffer.from(pic.data) };
					this.setCoverCache(folderKey, result);
					this.setCoverCache(keyPrefix, result);
					return result;
				}
			} catch {}

			return null;
		})();

		return slot.coverPromise;
	}

	ackEvents(input: { deadReleaseIds?: unknown; discoveredTorrentIds?: unknown } = {}) {
		if (Array.isArray(input.deadReleaseIds)) {
			for (const id of input.deadReleaseIds) {
				const num = toNullableInt(id);
				if (num) this.deadReleaseIds.delete(num);
			}
		}
		if (Array.isArray(input.discoveredTorrentIds)) {
			for (const id of input.discoveredTorrentIds) {
				const num = toNullableInt(id);
				if (num) this.discoveredFiles.delete(num);
			}
		}
	}

	// ==================== Status & statistics ====================

	private summarizeSlot(slot: EngineSlot): SlotSummary {
		const trackPath = slot.file.path || slot.file.name || "";
		return {
			slotId: slot.id,
			dbId: slot.dbId,
			title: slot.title,
			releaseTitle: slot.releaseTitle || slot.title,
			trackTitle: slot.trackTitle || slot.filename,
			trackArtist: slot.trackArtist || "",
			filename: slot.filename,
			filePath: slot.filePath,
			trackDir: normalizeDir(trackPath),
			magnet: slot.rawMagnet,
			genre: slot.genre,
			year: slot.year,
			year_start: slot.year_start ?? slot.year,
			year_end: slot.year_end ?? slot.year,
		};
	}

	getStatus(): EngineStatus {
		const slot = this.currentSlot;
		const next = this.nextSlot;
		const isInitializing = Boolean(this.loadingCurrentPromise) || (!slot && this.candidateQueue.length > 0);
		const trackPath = slot ? slot.file.path || slot.file.name : "";

		const discovered: EngineStatus["events"]["discoveredFiles"] = [];
		for (const [torrentId, files] of this.discoveredFiles) discovered.push({ torrentId, files });

		return {
			slotId: slot?.id ?? null,
			dbId: slot?.dbId ?? null,
			title: slot?.title ?? (isInitializing ? "Connecting to BitTorrent swarm..." : "Idle"),
			releaseTitle: slot?.releaseTitle || slot?.title || "—",
			trackTitle: slot?.trackTitle || slot?.filename || (isInitializing ? "Connecting to radio stream..." : "Idle"),
			trackArtist: slot?.trackArtist || "—",
			filename: slot?.filename ?? "",
			filePath: slot?.filePath ?? "",
			magnet: slot?.rawMagnet ?? null,
			genre: slot?.genre ?? null,
			year: slot?.year ?? null,
			year_start: slot?.year_start ?? slot?.year ?? null,
			year_end: slot?.year_end ?? slot?.year ?? null,
			peers: slot && !slot.torrent.destroyed ? slot.torrent.numPeers : 0,
			downloadSpeed: slot && !slot.torrent.destroyed ? slot.torrent.downloadSpeed : 0,
			uploadSpeed: this.client.uploadSpeed || 0,
			progress: slot ? Math.round(slot.file.progress * 100) : 0,
			nextTrackReady: Boolean(next),
			nextSlotId: next?.id ?? null,
			next: next ? this.summarizeSlot(next) : null,
			isInitializing,
			candidateCount: this.candidateQueue.length,
			shuffleMode: this.shuffleMode,
			loopMode: this.loopMode,
			trackDir: trackPath ? normalizeDir(trackPath) : "",
			hasSlot: Boolean(slot),
			lastError: this.lastError,
			activeDeviceId: this.activeDevice?.id ?? null,
			activeDeviceName: this.activeDevice?.name ?? null,
			playback: this.playbackSnapshot(slot),
			events: {
				deadReleaseIds: Array.from(this.deadReleaseIds),
				discoveredFiles: discovered,
			},
		};
	}

	/** Size and type of a slot's audio, for ranged streaming to remote devices. */
	getTrackInfo(slotId: unknown): TrackInfo {
		const slot = this.getSlotForStream(slotId, { strict: true });
		if (!slot || slot.torrent.destroyed) throw new Error("Track is no longer available on the desktop");
		return { slotId: slot.id, size: slot.file.length, mime: audioMimeType(slot.file.name), name: slot.file.name };
	}

	private liveTorrents(): Torrent[] {
		return this.client.torrents.filter((t) => !t.destroyed);
	}

	private countSeeds(torrent: Torrent): number {
		let seeds = 0;
		for (const wire of torrent.wires) if (wire.isSeeder) seeds++;
		return seeds;
	}

	getTrayStats(): Omit<TrayStats, "slaves"> {
		let peers = 0;
		let seeds = 0;
		for (const torrent of this.liveTorrents()) {
			peers += torrent.numPeers;
			seeds += this.countSeeds(torrent);
		}
		return {
			downloadSpeed: this.client.downloadSpeed || 0,
			uploadSpeed: this.client.uploadSpeed || 0,
			peers,
			seeds,
		};
	}

	getEngineSummary(): EngineSummaryStats {
		const tray = this.getTrayStats();
		return {
			runtime: typeof Bun !== "undefined" ? `Bun ${Bun.version}` : `Node ${process.version}`,
			shell: this.shell,
			uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
			peers: tray.peers,
			seeds: tray.seeds,
			downloadSpeed: tray.downloadSpeed,
			uploadSpeed: tray.uploadSpeed,
			activeTorrents: this.liveTorrents().length,
			currentTitle: this.currentSlot ? `${this.currentSlot.title} — ${this.currentSlot.filename}` : null,
			nextTitle: this.nextSlot ? `${this.nextSlot.title} — ${this.nextSlot.filename}` : null,
			prefetchReady: Boolean(this.nextSlot),
			candidateCount: this.candidateQueue.length,
		};
	}

	private describeTorrent(torrent: Torrent): { role: TorrentRole; title: string; dbId: number | null; files: string[]; retainedAt: number | null } {
		if (this.currentSlot?.torrent === torrent) {
			const files = [this.currentSlot.filename];
			if (this.nextSlot?.torrent === torrent) files.push(this.nextSlot.filename);
			return { role: "current", title: this.currentSlot.title, dbId: this.currentSlot.dbId, files, retainedAt: null };
		}
		if (this.nextSlot?.torrent === torrent) {
			return { role: "next", title: this.nextSlot.title, dbId: this.nextSlot.dbId, files: [this.nextSlot.filename], retainedAt: null };
		}
		const retained = this.seedCache.get(torrent.infoHash);
		if (retained) {
			return { role: "cached", title: retained.title, dbId: retained.dbId, files: [...retained.files], retainedAt: retained.retainedAt };
		}
		const slot = this.findSlotByTorrent(torrent);
		return {
			role: "retiring",
			title: slot?.title ?? (torrent.name || torrent.infoHash),
			dbId: slot?.dbId ?? null,
			files: slot ? [slot.filename] : [],
			retainedAt: null,
		};
	}

	getSeedingStats(): SeedingStats {
		const entries: TorrentEntryStats[] = [];
		let sessionUploaded = this.archivedTotals.uploaded;
		let sessionReceived = this.archivedTotals.received;
		let memoryBytes = 0;

		for (const torrent of this.liveTorrents()) {
			const info = this.describeTorrent(torrent);
			sessionUploaded += torrent.uploaded || 0;
			sessionReceived += torrent.received || 0;
			memoryBytes += torrent.downloaded || 0;
			entries.push({
				infoHash: torrent.infoHash,
				torrentId: info.dbId,
				title: info.title,
				files: info.files,
				role: info.role,
				cachedBytes: torrent.downloaded || 0,
				uploadedBytes: torrent.uploaded || 0,
				downloadedBytes: torrent.received || 0,
				uploadSpeed: torrent.uploadSpeed || 0,
				downloadSpeed: torrent.downloadSpeed || 0,
				peers: torrent.numPeers,
				seeds: this.countSeeds(torrent),
				uploadsAllowed: this.isUploadAllowed(torrent),
				retainedAt: info.retainedAt,
			});
		}

		const roleOrder: Record<TorrentRole, number> = { current: 0, next: 1, retiring: 2, cached: 3 };
		entries.sort(
			(a, b) => roleOrder[a.role] - roleOrder[b.role] || (b.retainedAt ?? 0) - (a.retainedAt ?? 0),
		);

		return {
			config: { ...this.seeding },
			uploadSpeed: this.client.uploadSpeed || 0,
			downloadSpeed: this.client.downloadSpeed || 0,
			sessionUploadedBytes: sessionUploaded,
			sessionDownloadedBytes: sessionReceived,
			cacheBytes: this.cacheBytes(),
			memoryBytes,
			cachedFiles: this.cachedFileCount(),
			entries,
		};
	}

	async destroy(): Promise<void> {
		if (this.isDestroyed) return;
		this.isDestroyed = true;
		clearInterval(this.policyTimer);
		for (const timer of this.retireTimers) clearTimeout(timer);
		this.retireTimers.clear();
		this.retiredSlots.clear();
		this.allSlots.clear();
		this.seedCache.clear();
		this.playedFiles.clear();
		this.candidateQueue = [];
		this.currentSlot = null;
		this.nextSlot = null;

		await new Promise<void>((resolve) => {
			try {
				this.client.destroy(() => resolve());
			} catch {
				resolve();
			}
		});
	}
}
