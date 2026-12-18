import {
	describeStation,
	emptyStationFilter,
	findPreset,
	isOpenStation,
	normalizeStationFilter,
	type FilterPreview,
	type GenreCount,
	type StationFilter,
	type StationPreset,
} from "../../shared/station-filter.ts";
import type {
	ActiveFilterState,
	AudioFileEntry,
	AuthConfigPayload,
	EngineStatsPayload,
	EngineStatus,
	FavoriteItem,
	HistoryItem,
	LoopMode,
	PairedEngineInfo,
	PublicAppConfig,
	ReleaseCounts,
	ReleaseItem,
	ShuffleMode,
	UserProfile,
} from "../../shared/types.ts";
import type { PwaInstallState } from "../lib/pwa.ts";
import { normalizeTrackPath } from "../lib/tracks.ts";
import type { RemoteLinkSnapshot } from "../bridge/slave-bridge.ts";
import { Store } from "./store.ts";

export const TAB_IDS = ["tabPlayer", "tabConstructor", "tabFavorites", "tabHistory", "tabReleases", "tabEngine"] as const;
export type TabId = (typeof TAB_IDS)[number];

/** `local`: desktop engine on this machine · `slave`: streaming from the user's desktop over WebRTC · `demo`: catalog only. */
export type AppMode = "demo" | "local" | "slave";
export type SwarmState = "live" | "buffering" | "danger";
export type ToastType = "info" | "success" | "error";

export interface Toast {
	id: number;
	message: string;
	type: ToastType;
	leaving: boolean;
}

export interface ConfirmRequest {
	title: string;
	message: string;
	confirmLabel: string;
	danger: boolean;
	resolve(ok: boolean): void;
}

export type DrawerState =
	| { kind: "idle" }
	| { kind: "loading"; torrentId: number | null }
	| { kind: "ready"; torrentId: number | null; title: string | null; magnet: string | null; files: AudioFileEntry[] }
	| { kind: "empty"; torrentId: number | null; magnet: string | null }
	| { kind: "desktop-required"; torrentId: number | null }
	| { kind: "error"; torrentId: number | null };

export type AuthFlowState = { kind: "idle" } | { kind: "starting" } | { kind: "waiting-browser"; url: string; opened: boolean };

export interface PairModalState {
	code: string;
	deviceName: string;
	status: "loading" | "pending" | "approved" | "denied" | "expired" | "error";
	error?: string;
	busy?: boolean;
}

export interface HistoryState {
	items: HistoryItem[];
	page: number;
	limit: number;
	totalPages: number;
	total: number;
	isLoading: boolean;
	loaded: boolean;
	error: boolean;
}

export interface LibraryState {
	status: "all" | "active" | "favorites" | "banned" | "dead";
	search: string;
	sort: string;
	items: ReleaseItem[];
	page: number;
	limit: number;
	totalPages: number;
	isLoading: boolean;
	loaded: boolean;
}

export interface AppState {
	ready: boolean;
	activeTab: TabId;
	mode: AppMode;
	/** Running inside the Electrobun desktop WebView. */
	embedded: boolean;
	pwaInstall: PwaInstallState;
	releaseDownloadUrl: string;
	config: PublicAppConfig | null;
	user: UserProfile | null;
	masterOnline: boolean;

	status: EngineStatus | null;
	/** Slot whose audio is being fetched (slave transfers show progress for it). */
	loadingSlotId: number | null;
	coverUrl: string | null;
	isPlaying: boolean;
	playLabel: string | null;
	swarm: SwarmState;
	shuffleMode: ShuffleMode;
	loopMode: LoopMode;
	volume: number;
	currentTime: number;
	duration: number;
	bufferedFrac: number;
	/** Another device of the account is playing; the time shown is its playhead. */
	remotePlayer: string | null;

	favorites: FavoriteItem[];
	favoritesLoaded: boolean;
	favoritesError: boolean;
	favFilter: "track" | "release";
	history: HistoryState;
	library: LibraryState;
	releaseCounts: ReleaseCounts | null;

	/** Catalog genres with their release counts, by name. */
	genreCounts: GenreCount[];
	/** Decades the catalog spans, oldest first (1990 = the 1990s). */
	catalogDecades: number[];
	activeFilter: ActiveFilterState | null;
	/** The tuner's working copy; it only plays once tuned. */
	tuner: StationFilter;
	tunerPreview: FilterPreview | null;
	tunerPreviewLoading: boolean;
	tunerApplying: boolean;
	/** The saved station the tuner was loaded from or last saved as. */
	tunerPresetId: number | null;
	presets: StationPreset[];

	drawer: DrawerState;
	engineStats: EngineStatsPayload | null;
	engineStatsError: string | null;
	pairedEngines: PairedEngineInfo[];
	remote: RemoteLinkSnapshot | null;

	authModalOpen: boolean;
	authConfig: AuthConfigPayload | null;
	authFlow: AuthFlowState;
	pairModal: PairModalState | null;
	desktopPromptOpen: boolean;
	confirm: ConfirmRequest | null;
	toasts: Toast[];
}

export const DEFAULT_RELEASE_URL = "https://github.com/sliterok/music-streaming/releases/latest";

export function emptyTuner(): StationFilter {
	return emptyStationFilter();
}

export const store = new Store<AppState>({
	ready: false,
	activeTab: "tabPlayer",
	mode: "demo",
	embedded: false,
	pwaInstall: "unsupported",
	releaseDownloadUrl: DEFAULT_RELEASE_URL,
	config: null,
	user: null,
	masterOnline: false,

	status: null,
	loadingSlotId: null,
	coverUrl: null,
	isPlaying: false,
	playLabel: null,
	swarm: "buffering",
	shuffleMode: "sequential",
	loopMode: "off",
	volume: 0.9,
	currentTime: 0,
	duration: 0,
	bufferedFrac: 0,
	remotePlayer: null,

	favorites: [],
	favoritesLoaded: false,
	favoritesError: false,
	favFilter: "track",
	history: { items: [], page: 1, limit: 30, totalPages: 1, total: 0, isLoading: false, loaded: false, error: false },
	library: {
		status: "all",
		search: "",
		sort: "title:asc",
		items: [],
		page: 1,
		limit: 30,
		totalPages: 1,
		isLoading: false,
		loaded: false,
	},
	releaseCounts: null,

	genreCounts: [],
	catalogDecades: [],
	activeFilter: null,
	tuner: emptyTuner(),
	tunerPreview: null,
	tunerPreviewLoading: false,
	tunerApplying: false,
	tunerPresetId: null,
	presets: [],

	drawer: { kind: "idle" },
	engineStats: null,
	engineStatsError: null,
	pairedEngines: [],
	remote: null,

	authModalOpen: false,
	authConfig: null,
	authFlow: { kind: "idle" },
	pairModal: null,
	desktopPromptOpen: false,
	confirm: null,
	toasts: [],
});

export function isGitHubUser(user: UserProfile | null): boolean {
	return Boolean(user && user.oauth_provider === "github");
}

export function findMatchingTrackFavorite(
	favorites: FavoriteItem[],
	title: string | null | undefined,
	filename: string | null | undefined,
	filePath?: string | null,
): FavoriteItem | undefined {
	const normPath = normalizeTrackPath(filePath);
	const normName = normalizeTrackPath(filename);
	if (!normPath && !normName) return undefined;

	const sameReleaseTitle = (f: FavoriteItem) => !title || f.title === title || f.release_title === title;
	const candidates = favorites.filter((f) => f.type === "track" && Boolean(f.filename) && sameReleaseTitle(f));
	if (normPath) {
		const exact = candidates.find((f) => normalizeTrackPath(f.filename) === normPath);
		if (exact) return exact;
		const suffix = candidates.find((f) => {
			const favPath = normalizeTrackPath(f.filename);
			return favPath.includes("/") && normPath.endsWith(`/${favPath}`);
		});
		if (suffix) return suffix;
	}
	if (!normName) return undefined;
	return candidates.find((f) => {
		const favPath = normalizeTrackPath(f.filename);
		// Legacy basename-only favorites match any variant of that basename; path-qualified favorites must match their own folder.
		if (favPath.includes("/")) return favPath === normName || (normPath ? favPath === normPath : false);
		return f.filename === filename || favPath === normName;
	});
}

export function isTrackFavorite(
	favorites: FavoriteItem[],
	title: string | null | undefined,
	filename: string | null | undefined,
	filePath?: string | null,
) {
	return Boolean(findMatchingTrackFavorite(favorites, title, filename, filePath));
}

export function isReleaseFavorite(favorites: FavoriteItem[], torrentId: number | null | undefined) {
	if (!torrentId) return false;
	return favorites.some((f) => f.type === "release" && Number(f.torrent_id) === Number(torrentId));
}

/** The station that is playing, also from servers that only report genres and an era. */
export function activeStation(filter: ActiveFilterState | null): StationFilter {
	if (!filter) return emptyStationFilter();
	return normalizeStationFilter(
		filter.station ?? { genreConstructor: filter.genreConstructor, yearFrom: filter.yearFrom, yearTo: filter.yearTo },
	);
}

export function describeActiveFilter(filter: ActiveFilterState | null, presets: readonly StationPreset[] = []): string {
	const station = activeStation(filter);
	const preset = findPreset(presets, station);
	if (preset) return `Station: ${preset.name}`;
	return `Station: ${isOpenStation(station) ? "All Releases" : describeStation(station)}`;
}
