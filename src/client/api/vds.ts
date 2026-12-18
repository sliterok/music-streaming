import type { FilterPreview, GenreCount, StationFilter, StationPreset } from "../../shared/station-filter.ts";
import type {
	ActiveFilterState,
	AudioFileEntry,
	AuthConfigPayload,
	AuthMePayload,
	DemoStatus,
	FavoriteItem,
	IceServersPayload,
	PagedHistory,
	PagedReleases,
	PairedEngineInfo,
	PairingInfoPayload,
	PublicAppConfig,
	ReleaseCounts,
	ReleaseFilesPayload,
	ReleaseItem,
	ReleaseRef,
	ReleaseStatus,
	ShuffleMode,
	LoopMode,
	UserProfile,
	UserSettingsRow,
} from "../../shared/types.ts";
import { myDeviceId } from "../lib/device.ts";

export class ApiError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

const LEGACY_USER_KEY = "radio_user_id";
const GUEST_COOKIE_MAX_AGE_SEC = 365 * 24 * 3600;

/** The pre-cookie client kept guest ids in localStorage; carry them over once. */
let guestUserId: number | null = (() => {
	const legacy = parseInt(localStorage.getItem(LEGACY_USER_KEY) || "", 10);
	const hasCookie = /(?:^|;\s*)radio_user_id=/.test(document.cookie);
	return !hasCookie && legacy > 0 ? legacy : null;
})();

/** Guests may also identify via header; signed-in accounts rely on the HttpOnly session cookie. */
export function setGuestIdentity(user: UserProfile | null) {
	localStorage.removeItem(LEGACY_USER_KEY);
	if (user && user.oauth_provider !== "github") {
		guestUserId = user.id;
		document.cookie = `radio_user_id=${user.id}; Path=/; Max-Age=${GUEST_COOKIE_MAX_AGE_SEC}; SameSite=Lax`;
	} else {
		guestUserId = null;
	}
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
	const headers = new Headers(init.headers);
	headers.set("x-device-id", myDeviceId);
	if (guestUserId) headers.set("x-user-id", String(guestUserId));
	if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
	const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
	if (!res.ok) {
		let message = `Request failed (${res.status})`;
		try {
			const body = (await res.json()) as { error?: string };
			if (body?.error) message = body.error;
		} catch {}
		throw new ApiError(message, res.status);
	}
	return (await res.json()) as T;
}

const post = <T>(path: string, body: unknown = {}) => request<T>(path, { method: "POST", body: JSON.stringify(body) });
const put = <T>(path: string, body: unknown = {}) => request<T>(path, { method: "PUT", body: JSON.stringify(body) });
const del = <T>(path: string) => request<T>(path, { method: "DELETE" });

export interface CatalogPickResult {
	releases: ReleaseItem[];
	currentFilter: ActiveFilterState;
}

export interface FiltersPayload {
	genres: string[];
	genreCounts?: GenreCount[];
	years: number[];
	currentFilter: ActiveFilterState;
}

export interface PrevHistoryPayload {
	historyId: number;
	filename: string;
	release: ReleaseRef;
}

/** The tuner's working copy of a station; groups may still be empty while being edited. */
export type ConstructorFilter = StationFilter;

export const vds = {
	getConfig: () => request<PublicAppConfig>("/api/config"),
	getMe: () => request<AuthMePayload>("/api/auth/me"),
	getAuthConfig: () => request<AuthConfigPayload>("/api/auth/config"),
	saveAuthConfig: (clientId: string, clientSecret: string) =>
		post<{ success: boolean; isConfigured: boolean }>("/api/auth/config", { clientId, clientSecret }),
	devLogin: () => post<{ success: boolean; user: UserProfile }>("/api/auth/dev-login", { username: "octocat" }),
	logout: () => post<{ success: boolean }>("/api/auth/logout"),
	exchangeTicket: (ticket: string) => post<{ success: boolean; user: UserProfile }>("/api/auth/exchange-ticket", { ticket }),
	getSessionToken: () => request<{ userId: number; sessionToken: string }>("/api/auth/session-token"),
	getIceServers: () => request<IceServersPayload>("/api/rtc/ice-servers"),

	getStatus: () => request<DemoStatus>("/api/status"),
	pickCatalog: (body: { limit: number; excludeIds: number[] }) => post<CatalogPickResult>("/api/catalog/pick", body),
	getFilters: () => request<FiltersPayload>("/api/filters"),
	previewFilter: (filter: StationFilter, sampleSize: number) =>
		post<FilterPreview>("/api/filter/preview", { station: filter, sampleSize }),
	applyFilter: (filter: StationFilter) =>
		post<{ success: boolean; matchingCount: number; currentFilter: ActiveFilterState }>("/api/filter", { station: filter }),

	listPresets: () => request<{ presets: StationPreset[] }>("/api/presets"),
	createPreset: (name: string, filter: StationFilter) => post<{ preset: StationPreset }>("/api/presets", { name, filter }),
	updatePreset: (id: number, patch: { name?: string; filter?: StationFilter }) =>
		put<{ preset: StationPreset }>(`/api/presets/${id}`, patch),
	deletePreset: (id: number) => del<{ success: boolean }>(`/api/presets/${id}`),

	getUserSettings: () => request<UserSettingsRow>("/api/user/settings"),
	reportPlayback: (
		body: {
			volume?: number;
			position?: number;
			duration?: number;
			isPlaying?: boolean;
			shuffleMode?: ShuffleMode;
			loopMode?: LoopMode;
			deviceId?: string;
			last_torrent_id?: number | null;
			last_filename?: string | null;
		},
		opts?: { keepalive?: boolean },
	) => request<unknown>("/api/user/playback", { method: "POST", body: JSON.stringify(body), keepalive: opts?.keepalive }),

	getPairingInfo: (code: string) => request<PairingInfoPayload>(`/api/pair/info?code=${encodeURIComponent(code)}`),
	approvePairing: (code: string, name?: string) => post<{ ok: boolean; engine: PairedEngineInfo }>("/api/pair/approve", { code, name }),
	denyPairing: (code: string) => post<{ ok: boolean }>("/api/pair/deny", { code }),
	listPairedEngines: () => request<{ engines: PairedEngineInfo[] }>("/api/engines"),
	revokePairedEngine: (id: number) => del<{ ok: boolean }>(`/api/engines/${id}`),

	getFavorites: () => request<{ favorites: FavoriteItem[] }>("/api/user/favorites"),
	toggleTrackFavorite: (body: {
		title: string;
		filename: string;
		genre?: string | null;
		year_start?: number | null;
		year_end?: number | null;
		torrent_id?: number | null;
	}) => post<{ success: boolean; isFavorite: 0 | 1 }>("/api/user/favorites/track", body),
	toggleReleaseFavorite: (id: number) => post<{ success: boolean; isFavorite: 0 | 1 }>("/api/user/favorites/release", { id }),

	getHistory: (page: number, limit: number) => request<PagedHistory>(`/api/user/history?page=${page}&limit=${limit}`),
	addHistory: (body: {
		torrent_id: number;
		title: string;
		filename: string;
		genre: string | null;
		year_start: number | null;
		year_end: number | null;
	}) => post<{ success: boolean; historyId: number }>("/api/user/history", body),
	getPrevHistory: (currentHistoryId: number | null) =>
		request<PrevHistoryPayload>(
			`/api/user/history/prev${currentHistoryId ? `?currentHistoryId=${encodeURIComponent(currentHistoryId)}` : ""}`,
		),

	getReleases: (params: { page: number; limit: number; status: string; search: string; sortBy: string; order: string }) =>
		request<PagedReleases>(`/api/releases?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`),
	getReleaseCounts: () => request<ReleaseCounts>("/api/releases/counts"),
	getRelease: (id: number) => request<ReleaseItem>(`/api/releases/${id}`),
	getReleaseFiles: (id: number) => request<ReleaseFilesPayload>(`/api/releases/${id}/files`),
	saveReleaseFiles: (id: number, files: AudioFileEntry[]) => post<unknown>(`/api/releases/${id}/files`, { files }),
	setReleaseStatus: (id: number, status: ReleaseStatus) => post<unknown>(`/api/releases/${id}/status`, { status }),
};
