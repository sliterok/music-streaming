import type {
	ActiveFilterState,
	AudioFileEntry,
	AuthConfigPayload,
	EngineStatsPayload,
	EngineStatus,
	FavoriteItem,
	HistoryItem,
	LoopMode,
	PublicAppConfig,
	ReleaseCounts,
	ReleaseItem,
	ShuffleMode,
	UserProfile,
} from "../../shared/types.ts";
import type { ConstructorFilter } from "../api/vds.ts";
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

	favorites: FavoriteItem[];
	favoritesLoaded: boolean;
	favoritesError: boolean;
	favFilter: "track" | "release";
	history: HistoryState;
	library: LibraryState;
	releaseCounts: ReleaseCounts | null;

	genres: string[];
	activeFilter: ActiveFilterState | null;
	tuner: ConstructorFilter;
	tunerCount: number | null;
	tunerApplying: boolean;

	drawer: DrawerState;
	engineStats: EngineStatsPayload | null;
	engineStatsError: string | null;
	remote: RemoteLinkSnapshot | null;

	authModalOpen: boolean;
	authConfig: AuthConfigPayload | null;
	authFlow: AuthFlowState;
	desktopPromptOpen: boolean;
	confirm: ConfirmRequest | null;
	toasts: Toast[];
}

export const DEFAULT_RELEASE_URL = "https://github.com/sliterok/music-streaming/releases/latest";

export function emptyTuner(): ConstructorFilter {
	return { conjunction: "AND", groups: [], yearFrom: null, yearTo: null };
}

export const store = new Store<AppState>({
	ready: false,
	activeTab: "tabPlayer",
	mode: "demo",
	embedded: false,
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
	shuffleMode: "radio",
	loopMode: "off",
	volume: 0.9,
	currentTime: 0,
	duration: 0,
	bufferedFrac: 0,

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

	genres: [],
	activeFilter: null,
	tuner: emptyTuner(),
	tunerCount: null,
	tunerApplying: false,

	drawer: { kind: "idle" },
	engineStats: null,
	engineStatsError: null,
	remote: null,

	authModalOpen: false,
	authConfig: null,
	authFlow: { kind: "idle" },
	desktopPromptOpen: false,
	confirm: null,
	toasts: [],
});

export function isGitHubUser(user: UserProfile | null): boolean {
	return Boolean(user && user.oauth_provider === "github");
}

export function isTrackFavorite(favorites: FavoriteItem[], title: string | null | undefined, filename: string | null | undefined) {
	if (!filename) return false;
	return favorites.some(
		(f) => f.type === "track" && f.filename === filename && (!title || f.title === title || f.release_title === title),
	);
}

export function isReleaseFavorite(favorites: FavoriteItem[], torrentId: number | null | undefined) {
	if (!torrentId) return false;
	return favorites.some((f) => f.type === "release" && Number(f.torrent_id) === Number(torrentId));
}

export function describeActiveFilter(filter: ActiveFilterState | null): string {
	let desc = "All Releases";
	const groups = filter?.genreConstructor?.groups ?? [];
	const nonEmpty = groups.filter((g) => g.genres && g.genres.length > 0);
	if (nonEmpty.length > 0) desc = nonEmpty.map((g) => g.genres.join("/")).join(" & ");
	const from = filter?.yearFrom;
	const to = filter?.yearTo;
	if (from || to) desc += ` (${from || "…"}–${to || "…"})`;
	return `Station: ${desc}`;
}
