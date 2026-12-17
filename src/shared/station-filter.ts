import type { GenreGroup, ReleaseItem } from "./types.ts";

/**
 * Everything that shapes a radio station. Stored as the listener's active
 * filter (`user_settings.filter_json`) and in saved presets; older rows that
 * only hold genre groups and an era still parse.
 */
export interface StationFilter {
	/** How genre groups combine. */
	conjunction: "AND" | "OR";
	groups: GenreGroup[];
	yearFrom: number | null;
	yearTo: number | null;
	/** Releases tagged with any of these never play. */
	excludeGenres: string[];
	/** The release title must contain one of these (artist names work: titles read "Artist - Album"). */
	titleInclude: string[];
	/** Releases whose title contains any of these are skipped ("live", "remaster", "VA"…). */
	titleExclude: string[];
	/** Only releases the listener liked, or that hold a liked track. */
	likedOnly: boolean;
	/** Only releases the listener has never played. */
	unplayedOnly: boolean;
}

export interface StationPreset {
	id: number;
	name: string;
	filter: StationFilter;
	createdAt: number;
	updatedAt: number;
}

export interface GenreCount {
	genre: string;
	count: number;
}

export interface FilterPreview {
	count: number;
	/** A random handful of matching releases. */
	sample: ReleaseItem[];
	/** The most common genres in the matching pool that the filter doesn't name yet. */
	topGenres: GenreCount[];
}

export const STATION_LIMITS = {
	groups: 8,
	genresPerGroup: 24,
	excludeGenres: 24,
	titleTerms: 8,
	termLength: 60,
	presetName: 48,
	presets: 40,
} as const;

export function emptyStationFilter(): StationFilter {
	return {
		conjunction: "AND",
		groups: [],
		yearFrom: null,
		yearTo: null,
		excludeGenres: [],
		titleInclude: [],
		titleExclude: [],
		likedOnly: false,
		unplayedOnly: false,
	};
}

type Loose = Record<string, unknown>;

const isObject = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

const GENRE_SEPARATORS = /[,;|/]/;
/** Titles keep slashes: "AC/DC" is one term. */
const TERM_SEPARATORS = /[,;|]/;

/** Trims, drops blanks and "all", de-duplicates case-insensitively and sorts. */
function cleanList(raw: unknown, limit: number, separators: RegExp = GENRE_SEPARATORS): string[] {
	const maxLength = STATION_LIMITS.termLength;
	const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(separators) : [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of items) {
		if (typeof item !== "string") continue;
		const value = item.trim().replace(/\s+/g, " ").slice(0, maxLength);
		const key = value.toLowerCase();
		if (!value || key === "all" || seen.has(key)) continue;
		seen.add(key);
		out.push(value);
	}
	return out.sort(byName).slice(0, limit);
}

function parseYear(raw: unknown): number | null {
	if (raw === null || raw === undefined || raw === "") return null;
	const num = typeof raw === "number" ? Math.trunc(raw) : parseInt(String(raw), 10);
	return Number.isInteger(num) && num > 0 && num < 10000 ? num : null;
}

const parseFlag = (raw: unknown) => raw === true || raw === 1 || raw === "1" || raw === "true";

function parseOperator(raw: unknown, fallback: "AND" | "OR"): "AND" | "OR" {
	const value = String(raw ?? "").toUpperCase();
	return value === "AND" || value === "OR" ? value : fallback;
}

/**
 * Canonical form of anything a client, an old settings row or a preset holds:
 * empty groups dropped, lists de-duplicated and sorted, the era ordered.
 * Two filters that select the same releases normalize to equal JSON.
 */
export function normalizeStationFilter(input: unknown): StationFilter {
	const filter = emptyStationFilter();
	if (!isObject(input)) return filter;

	// Legacy shapes: `{ genreConstructor: {...}, yearFrom, yearTo }` and `{ genres, genreMode }`.
	const nested = isObject(input.genreConstructor) ? input.genreConstructor : null;
	const source: Loose = { ...nested };
	for (const [key, value] of Object.entries(input)) if (value !== undefined) source[key] = value;

	if (Array.isArray(source.groups)) {
		filter.conjunction = parseOperator(source.conjunction, "AND");
		for (const group of source.groups) {
			if (!isObject(group)) continue;
			const genres = cleanList(group.genres, STATION_LIMITS.genresPerGroup);
			if (genres.length > 0) filter.groups.push({ operator: parseOperator(group.operator, "OR"), genres });
			if (filter.groups.length >= STATION_LIMITS.groups) break;
		}
	} else {
		const genres = cleanList(source.genres ?? source.genre, STATION_LIMITS.genresPerGroup);
		if (genres.length > 0) filter.groups.push({ operator: parseOperator(source.genreMode, "OR"), genres });
	}

	const rawFrom = input.yearFrom !== undefined ? input.yearFrom : nested?.yearFrom;
	const rawTo = input.yearTo !== undefined ? input.yearTo : nested?.yearTo;
	let from: number | null;
	let to: number | null;
	if (rawFrom !== undefined || rawTo !== undefined) {
		from = parseYear(rawFrom);
		to = parseYear(rawTo);
	} else {
		from = to = parseYear(source.year);
	}
	if (from !== null && to !== null && from > to) [from, to] = [to, from];
	filter.yearFrom = from;
	filter.yearTo = to;

	const named = new Set(filter.groups.flatMap((g) => g.genres.map((x) => x.toLowerCase())));
	filter.excludeGenres = cleanList(source.excludeGenres, STATION_LIMITS.excludeGenres).filter((g) => !named.has(g.toLowerCase()));
	filter.titleInclude = cleanList(source.titleInclude, STATION_LIMITS.titleTerms, TERM_SEPARATORS);
	filter.titleExclude = cleanList(source.titleExclude, STATION_LIMITS.titleTerms, TERM_SEPARATORS);
	filter.likedOnly = parseFlag(source.likedOnly);
	filter.unplayedOnly = parseFlag(source.unplayedOnly);
	return filter;
}

/** Equal keys select the same releases (genre and title matching ignore case). */
export function stationFilterKey(filter: unknown): string {
	return JSON.stringify(normalizeStationFilter(filter)).toLowerCase();
}

export function isOpenStation(filter: StationFilter): boolean {
	return stationFilterKey(filter) === stationFilterKey(emptyStationFilter());
}

export function formatEra(from: number | null, to: number | null): string {
	if (from === null && to === null) return "";
	if (from !== null && to !== null && from % 10 === 0 && to === from + 9) return `${from}s`;
	if (from !== null && to !== null && from === to) return String(from);
	return `${from ?? "…"}–${to ?? "…"}`;
}

/** A short human summary, e.g. `Techno/House · 1990s · liked · −Live`. */
export function describeStation(input: StationFilter): string {
	const f = normalizeStationFilter(input);
	const parts: string[] = [];
	const genres = f.groups.map((g) => g.genres.join(g.operator === "AND" ? "+" : "/"));
	parts.push(genres.length > 0 ? genres.join(f.conjunction === "AND" ? " & " : " | ") : "All genres");
	const era = formatEra(f.yearFrom, f.yearTo);
	if (era) parts.push(era);
	if (f.titleInclude.length > 0) parts.push(`“${f.titleInclude.join("”/“")}”`);
	if (f.likedOnly) parts.push("liked");
	if (f.unplayedOnly) parts.push("unheard");
	for (const g of f.excludeGenres) parts.push(`−${g}`);
	for (const t of f.titleExclude) parts.push(`−“${t}”`);
	return parts.join(" · ");
}

export function findPreset(presets: readonly StationPreset[], filter: unknown): StationPreset | null {
	const key = stationFilterKey(filter);
	return presets.find((p) => stationFilterKey(p.filter) === key) ?? null;
}

export function cleanPresetName(raw: unknown): string {
	return typeof raw === "string" ? raw.trim().replace(/\s+/g, " ").slice(0, STATION_LIMITS.presetName) : "";
}
