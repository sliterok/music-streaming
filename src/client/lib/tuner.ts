import type { GenreCount, StationFilter } from "../../shared/station-filter.ts";

/** The decades the catalog's release years span, e.g. [1980, 1990, 2000]. */
export function decadesOf(years: readonly number[]): number[] {
	const valid = years.filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2100);
	if (valid.length === 0) return [1960, 1970, 1980, 1990, 2000, 2010, 2020];
	const last = Math.max(...valid);
	const out: number[] = [];
	for (let d = Math.floor(Math.min(...valid) / 10) * 10; d <= last; d += 10) out.push(d);
	return out;
}

/** How much of a decade an era covers. */
export function decadeState(decade: number, from: number | null, to: number | null): "full" | "partial" | "none" {
	if (from === null && to === null) return "none";
	const lo = from ?? -Infinity;
	const hi = to ?? Infinity;
	if (decade + 9 < lo || decade > hi) return "none";
	return decade >= lo && decade + 9 <= hi ? "full" : "partial";
}

/**
 * The era after clicking a decade chip: it grows the era to reach the decade,
 * trims it from either end, narrows it to that decade, or clears it.
 */
export function toggleDecade(decade: number, from: number | null, to: number | null): { yearFrom: number | null; yearTo: number | null } {
	const start = decade;
	const end = decade + 9;
	if (from === start && to === end) return { yearFrom: null, yearTo: null };
	if (from === null && to === null) return { yearFrom: start, yearTo: end };
	if (start < (from ?? -Infinity) || end > (to ?? Infinity)) {
		return { yearFrom: from === null ? null : Math.min(from, start), yearTo: to === null ? null : Math.max(to, end) };
	}
	if (from === start) return { yearFrom: end + 1, yearTo: to };
	if (to === end) return { yearFrom: from, yearTo: start - 1 };
	return { yearFrom: start, yearTo: end };
}

/** Whether "only releases that also carry X" fits the station (groups joined by OR can't take it). */
export function canNarrow(tuner: StationFilter): boolean {
	return tuner.conjunction === "AND" || tuner.groups.filter((g) => g.genres.length > 0).length < 2;
}

/** Genres matching `query`: name prefixes first, then word starts, then anywhere; ties by size. */
export function rankGenres(counts: readonly GenreCount[], query: string, taken: ReadonlySet<string>, limit = 8): GenreCount[] {
	const q = query.trim().toLowerCase();
	const pool = counts.filter((g) => !taken.has(g.genre.toLowerCase()));
	if (!q) return [...pool].sort((a, b) => b.count - a.count).slice(0, limit);
	const scored: Array<[GenreCount, number]> = [];
	for (const g of pool) {
		const name = g.genre.toLowerCase();
		const at = name.indexOf(q);
		if (at < 0) continue;
		scored.push([g, at === 0 ? 0 : /[\s\-&/]/.test(name.charAt(at - 1)) ? 1 : 2]);
	}
	return scored
		.sort((a, b) => a[1] - b[1] || b[0].count - a[0].count)
		.slice(0, limit)
		.map(([g]) => g);
}
