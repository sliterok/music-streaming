import type { StationFilter } from "./station-filter.ts";

export type ReleaseStatus = "active" | "banned" | "dead";
export type ShuffleMode = "radio" | "release_shuffle" | "sequential";
export type LoopMode = "off" | "release" | "track";

export const SHUFFLE_MODES: readonly ShuffleMode[] = ["radio", "release_shuffle", "sequential"];
export const LOOP_MODES: readonly LoopMode[] = ["off", "release", "track"];

export function isShuffleMode(value: unknown): value is ShuffleMode {
	return typeof value === "string" && (SHUFFLE_MODES as readonly string[]).includes(value);
}

export function isLoopMode(value: unknown): value is LoopMode {
	return typeof value === "string" && (LOOP_MODES as readonly string[]).includes(value);
}

export interface GenreGroup {
	operator: "AND" | "OR";
	genres: string[];
}

export interface GenreConstructorQuery {
	conjunction: "AND" | "OR";
	groups: GenreGroup[];
	yearFrom?: number | null;
	yearTo?: number | null;
}

export interface ActiveFilterState {
	genreConstructor: GenreConstructorQuery;
	genres: string[];
	genreMode: "AND" | "OR";
	yearFrom: number | null;
	yearTo: number | null;
	/** The complete station definition; the fields above are its genre/era subset for older clients. */
	station: StationFilter;
}

/** A catalog row as stored on the VDS. */
export interface ReleaseItem {
	id: number;
	title: string;
	magnet: string;
	genre: string | null;
	year: number | null;
	year_start: number | null;
	year_end: number | null;
	status?: ReleaseStatus;
	last_played?: number;
	is_favorite?: number | boolean;
	file_list?: string | null;
}

/** The subset of a release the local engine needs to start a torrent. */
export interface ReleaseRef {
	id: number | null;
	title: string;
	magnet: string;
	genre: string | null;
	year: number | null;
	year_start: number | null;
	year_end: number | null;
}

export interface AudioFileEntry {
	name: string;
	path: string;
	length: number;
	isPlaying?: boolean;
	isFavorite?: boolean;
}

export interface ReleaseFilesPayload {
	id: number | null;
	title: string | null;
	magnet: string | null;
	files: AudioFileEntry[];
	cached?: boolean;
}

export interface UserProfile {
	id: number;
	email: string;
	display_name: string;
	oauth_provider: string;
	oauth_id?: string | null;
	avatar_url?: string | null;
}

export interface UserSettingsRow {
	user_id: number;
	pinned_release_id: number | null;
	filter_json: string | null;
	player_source: string;
	volume: number;
	playback_position: number;
	playback_duration: number;
	playback_state: string;
	shuffle: number;
	shuffle_mode: ShuffleMode;
	loop_mode: LoopMode;
	active_device_id: string | null;
	last_torrent_id: number | null;
	last_filename: string | null;
	/** Resolved catalog row for `last_torrent_id` when active, so clients can restore on boot. */
	last_release?: ReleaseItem | null;
	updated_at?: number;
}

export interface FavoriteItem {
	id: number;
	user_id: number;
	type: "track" | "release";
	torrent_id: number | null;
	title: string;
	release_title?: string | null;
	filename: string | null;
	magnet?: string | null;
	genre: string | null;
	year_start: number | null;
	year_end: number | null;
	created_at: number;
}

export interface HistoryItem {
	id: number;
	user_id: number;
	torrent_id: number;
	title: string;
	filename: string;
	magnet?: string | null;
	genre: string | null;
	year_start: number | null;
	year_end: number | null;
	played_at: number;
	is_release_favorite?: number | boolean;
	is_track_favorite?: number | boolean;
}

export interface ReleaseCounts {
	total: number;
	active: number;
	banned: number;
	dead: number;
	favorites: number;
}

export interface PagedReleases {
	releases: ReleaseItem[];
	total: number;
	page: number;
	limit: number;
	totalPages: number;
}

export interface PagedHistory {
	history: HistoryItem[];
	total: number;
	page: number;
	limit: number;
	totalPages: number;
}

export interface PublicAppConfig {
	mode: "vds";
	torrentTrafficOnVds: false;
	releaseDownloadUrl: string;
	devLoginEnabled: boolean;
	oauthConfigured: boolean;
	turnConfigured: boolean;
}

export interface AuthConfigPayload {
	isConfigured: boolean;
	clientId: string | null;
	redirectUri: string;
	setupAllowed: boolean;
	devLoginEnabled: boolean;
}

export interface AuthMePayload {
	user: UserProfile | null;
	masterOnline: boolean;
}

export interface PairedEngineInfo {
	id: number;
	name: string;
	created_at: number;
	last_used_at: number | null;
	online?: boolean;
}

export interface PairingStartPayload {
	code: string;
	pollSecret: string;
	pairUrl: string;
	expiresAt: number;
}

export interface PairingInfoPayload {
	code: string;
	deviceName: string;
	status: "pending" | "approved" | "denied" | "expired";
	expiresAt: number;
}

export type PairingPollPayload =
	| { status: "pending"; expiresAt: number }
	| { status: "approved"; engineToken: string; engineId: number; deviceName: string; userName: string }
	| { status: "denied" | "expired" };

// ==================== Local engine ====================

export interface SlotSummary {
	slotId: number;
	dbId: number | null;
	title: string;
	releaseTitle: string;
	trackTitle: string;
	trackArtist: string;
	filename: string;
	filePath?: string;
	trackDir: string;
	magnet: string | null;
	genre: string | null;
	year: number | null;
	year_start: number | null;
	year_end: number | null;
}

export interface EngineEvents {
	deadReleaseIds: number[];
	discoveredFiles: Array<{ torrentId: number; files: AudioFileEntry[] }>;
}

/** What the playing device last told the engine about its playhead. */
export interface PlaybackReport {
	deviceId: string;
	deviceName?: string;
	slotId: number | null;
	/** Seconds into the track. */
	position: number;
	duration: number;
	playing: boolean;
}

/**
 * Shared playhead of the account's current track, as the engine last heard it.
 * `position` is already advanced to the moment the status was produced, so a
 * receiver only extrapolates from when it got the status (no clock sync needed).
 */
export interface PlaybackSnapshot {
	slotId: number;
	position: number;
	duration: number;
	playing: boolean;
	deviceId: string | null;
	deviceName: string | null;
	/** Milliseconds since the playing device last reported. */
	ageMs: number;
}

/** Size and type of a slot's audio file, for ranged streaming to remote devices. */
export interface TrackInfo {
	slotId: number;
	size: number;
	mime: string;
	name: string;
}

/** Snapshot returned by the local engine (`GET /status`) and pushed to slaves. */
export interface EngineStatus {
	slotId: number | null;
	dbId: number | null;
	title: string;
	releaseTitle: string;
	trackTitle: string;
	trackArtist: string;
	filename: string;
	filePath?: string;
	magnet: string | null;
	genre: string | null;
	year: number | null;
	year_start: number | null;
	year_end: number | null;
	peers: number;
	downloadSpeed: number;
	uploadSpeed: number;
	progress: number;
	nextTrackReady: boolean;
	nextSlotId: number | null;
	next: SlotSummary | null;
	isInitializing: boolean;
	candidateCount: number;
	shuffleMode: ShuffleMode;
	loopMode: LoopMode;
	trackDir: string;
	hasSlot: boolean;
	lastError: string | null;
	activeDeviceId: string | null;
	activeDeviceName: string | null;
	/** Playhead of the current slot; null until a device reports playing it. */
	playback: PlaybackSnapshot | null;
	events: EngineEvents;
}

/** Snapshot returned by the VDS (`GET /api/status`) when no engine is reachable. */
export interface DemoStatus {
	demoMode: true;
	masterOnline: boolean;
	slotId: null;
	dbId: number | null;
	title: string;
	releaseTitle: string;
	trackTitle: string;
	trackArtist: string;
	filename: string;
	filePath?: string;
	magnet: string | null;
	genre: string | null;
	year: number | null;
	year_start: number | null;
	year_end: number | null;
	peers: number;
	downloadSpeed: number;
	progress: number;
	nextTrackReady: boolean;
	isReleaseFavorite: boolean;
	isTrackFavorite: boolean;
	currentFilter: ActiveFilterState;
	volume: number;
	playbackPosition: number;
	playbackDuration: number;
	playbackState: string;
	shuffleMode: ShuffleMode;
	activeDeviceId: string | null;
	loopMode: LoopMode;
	coverUrl: null;
}

export type SeedingMode = "disabled" | "current" | "last_n" | "max_bytes";

export const SEEDING_MODES: readonly SeedingMode[] = ["disabled", "current", "last_n", "max_bytes"];

export interface SeedingConfig {
	mode: SeedingMode;
	/** Used by `last_n`: how many recently played files stay seeded. */
	maxFiles: number;
	/** Used by `max_bytes`: in-memory budget for recently played files. */
	maxBytes: number;
}

export const DEFAULT_SEEDING_CONFIG: SeedingConfig = {
	mode: "disabled",
	maxFiles: 10,
	maxBytes: 512 * 1024 * 1024,
};

export type TorrentRole = "current" | "next" | "cached" | "retiring";

export interface TorrentEntryStats {
	infoHash: string;
	torrentId: number | null;
	title: string;
	files: string[];
	role: TorrentRole;
	cachedBytes: number;
	uploadedBytes: number;
	downloadedBytes: number;
	uploadSpeed: number;
	downloadSpeed: number;
	peers: number;
	seeds: number;
	uploadsAllowed: boolean;
	retainedAt: number | null;
}

export interface SeedingStats {
	config: SeedingConfig;
	uploadSpeed: number;
	downloadSpeed: number;
	sessionUploadedBytes: number;
	sessionDownloadedBytes: number;
	/** Bytes held by retained (no longer playing) torrents. */
	cacheBytes: number;
	/** Bytes held by every live torrent, including the current and prefetched ones. */
	memoryBytes: number;
	cachedFiles: number;
	entries: TorrentEntryStats[];
}

export interface EngineSummaryStats {
	runtime: string;
	shell: "electrobun" | "standalone";
	uptimeSec: number;
	peers: number;
	seeds: number;
	downloadSpeed: number;
	uploadSpeed: number;
	activeTorrents: number;
	currentTitle: string | null;
	nextTitle: string | null;
	prefetchReady: boolean;
	candidateCount: number;
}

export type TransportPath = "direct" | "turn" | "connecting";

export interface ConnectedSlaveInfo {
	peerId: string;
	deviceName: string;
	userAgent: string;
	transportPath: TransportPath;
	state: string;
	bytesSent: number;
	transferRateBps: number;
	rttMs: number | null;
	connectedAt: number;
	currentTransfer: { kind: "track" | "cover"; name: string; bytes: number; size: number } | null;
}

export type SignalingState = "unavailable" | "signed-out" | "connecting" | "online" | "offline";

export interface MasterRelayStatus {
	/** False when the WebRTC native addon could not be loaded on this platform. */
	available: boolean;
	state: SignalingState;
	userId: number | null;
	error: string | null;
	turnConfigured: boolean;
	slaves: ConnectedSlaveInfo[];
}

export interface EngineStatsPayload {
	engine: EngineSummaryStats;
	seeding: SeedingStats;
	master: MasterRelayStatus;
}

export interface TrayStats {
	downloadSpeed: number;
	uploadSpeed: number;
	peers: number;
	seeds: number;
	slaves: number;
}

export interface LocalHealthPayload {
	ok: true;
	mode: "local-p2p";
	runtime: string;
	shell: "electrobun" | "standalone";
	allowedOrigin: string;
	webrtcAvailable: boolean;
}

// ==================== Signaling (VDS WebSocket) ====================

export type SignalClientRole = "master" | "slave";

export interface SignalSlaveSummary {
	peerId: string;
	userAgent: string;
	deviceName: string;
	connectedAt: number;
}

export type SignalMessage =
	| {
			type: "room-state";
			masterOnline: boolean;
			masterInfo?: { connectedAt: number; runtime?: string } | null;
			slaves?: SignalSlaveSummary[];
			selfPeerId?: string;
	  }
	| ({ type: "slave-joined" } & SignalSlaveSummary)
	| { type: "slave-left"; peerId: string }
	| { type: "rtc-offer"; fromPeerId?: string; targetPeerId?: string; sdp: string }
	| { type: "rtc-answer"; fromPeerId?: string; targetPeerId?: string; sdp: string }
	| {
			type: "rtc-candidate";
			fromPeerId?: string;
			targetPeerId?: string;
			candidate: string;
			sdpMid: string;
	  }
	| { type: "kick-slave"; targetPeerId: string }
	| { type: "kicked"; reason?: string };

export interface IceServerEntry {
	urls: string | string[];
	username?: string;
	credential?: string;
}

export interface IceServersPayload {
	iceServers: IceServerEntry[];
	turnConfigured: boolean;
}
