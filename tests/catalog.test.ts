import { describe, expect, test } from "bun:test";
import { normalizeGenreQuery } from "../src/server/db.ts";
import { normalizeGenreList, normalizeGenreString } from "../src/server/genres.ts";
import { parseMagnet, parseTopicTitle, parseYears } from "../src/server/import-magnets.ts";
import {
	cleanFilenameDate,
	enhanceMagnet,
	isPlayableAudio,
	parseTrackFilename,
	pickTrackFromCandidates,
	scoreCoverFile,
	sortFileEntries,
} from "../src/engine/track-utils.ts";

describe("release titles", () => {
	test("years: ranges, two-digit ends and singles", () => {
		expect(parseYears("Artist - Discography (1995-2002)")).toEqual({ year: 1995, year_start: 1995, year_end: 2002 });
		expect(parseYears("Artist - Albums 1998-03")).toEqual({ year: 1998, year_start: 1998, year_end: 2003 });
		expect(parseYears("(Hardcore) Artist - Album - 1997, MP3, 320 kbps").year).toBe(1997);
		expect(parseYears("No year here")).toEqual({ year: null, year_start: null, year_end: null });
	});

	test("topic titles yield genre, clean title and years", () => {
		const parsed = parseTopicTitle("(Hardcore, Gabber) Some Artist - Great Album - 1996, MP3, 320 kbps");
		expect(parsed.title).toBe("Some Artist - Great Album");
		expect(parsed.year).toBe(1996);
		expect(parsed.genre).toBeTruthy();
		expect(parseTopicTitle(null).title).toBe("Unknown Release");
	});

	test("magnets carry the display name into the record", () => {
		const record = parseMagnet("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=(Techno)%20Artist%20-%20Record%20-%202001");
		expect(record.title).toContain("Artist - Record");
		expect(record.year).toBe(2001);
	});

	test("genres normalize to canonical names", () => {
		expect(normalizeGenreList("")).toEqual([]);
		expect(normalizeGenreString(null)).toBeNull();
		const list = normalizeGenreList("Hardcore, Gabber");
		expect(list.length).toBeGreaterThan(0);
		expect(new Set(list).size).toBe(list.length);
	});

	test("genre queries are sanitized", () => {
		const query = normalizeGenreQuery({ conjunction: "OR", groups: [{ operator: "AND", genres: ["Acid", 5, ""] }, "junk"] });
		expect(query.conjunction).toBe("OR");
		expect(query.groups[0]?.genres).toEqual(["Acid"]);
		expect(normalizeGenreQuery(null).groups).toEqual([]);
	});
});

describe("track utilities", () => {
	test("filenames become artist and title", () => {
		expect(parseTrackFilename("03 - Artist Name - Song Title.mp3")).toEqual({ artist: "Artist Name", title: "Song Title" });
		expect(parseTrackFilename("07 Just A Title.flac", "Fallback - Album")).toEqual({ artist: "Fallback", title: "Just A Title" });
		expect(parseTrackFilename("DJ X @ Club Night.mp3")).toEqual({ artist: "DJ X", title: "Club Night" });
		expect(parseTrackFilename(null).title).toBe("Unknown Track");
		expect(cleanFilenameDate("Live Set (2012-10-28)")).toBe("Live Set");
	});

	test("playable audio and covers", () => {
		expect(isPlayableAudio({ name: "a.mp3", path: "a.mp3", length: 10 })).toBe(true);
		expect(isPlayableAudio({ name: "a.txt", path: "a.txt", length: 10 })).toBe(false);
		expect(isPlayableAudio({ name: "a.flac", path: "a.flac", length: 0 })).toBe(false);
		const folder = scoreCoverFile({ name: "folder.jpg", path: "Album/folder.jpg", length: 50_000 }, "album");
		const random = scoreCoverFile({ name: "scan_back.jpg", path: "Album/Scans/scan_back.jpg", length: 50_000 }, "album");
		expect(folder).toBeGreaterThan(random);
	});

	test("magnets gain public trackers once", () => {
		const base = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567";
		const enhanced = enhanceMagnet(base);
		expect(enhanced.startsWith(base)).toBe(true);
		expect(enhanced).toContain("&tr=");
		expect(enhanceMagnet(enhanced).length).toBe(enhanced.length);
	});

	const files = ["03 c.mp3", "01 a.mp3", "02 b.mp3", "10 j.mp3"].map((name) => ({ name, path: `R/${name}`, length: 1 }));

	test("sequential mode walks tracks in natural order and loops releases", () => {
		expect(sortFileEntries([...files]).map((f) => f.name)).toEqual(["01 a.mp3", "02 b.mp3", "03 c.mp3", "10 j.mp3"]);
		expect(pickTrackFromCandidates([...files], { shuffleMode: "sequential", currentFilename: "02 b.mp3" })?.name).toBe("03 c.mp3");
		expect(pickTrackFromCandidates([...files], { shuffleMode: "sequential", currentFilename: "10 j.mp3" })).toBeNull();
		expect(pickTrackFromCandidates([...files], { shuffleMode: "sequential", currentFilename: "10 j.mp3", loopMode: "release" })?.name).toBe("01 a.mp3");
	});

	test("release shuffle avoids played files until the release loops", () => {
		const avoid = new Set(["01 a.mp3", "02 b.mp3", "03 c.mp3"]);
		expect(pickTrackFromCandidates([...files], { shuffleMode: "release_shuffle", avoidFiles: avoid, random: () => 0 })?.name).toBe("10 j.mp3");
		avoid.add("10 j.mp3");
		expect(pickTrackFromCandidates([...files], { shuffleMode: "release_shuffle", avoidFiles: avoid })).toBeNull();
		let reset = false;
		const looped = pickTrackFromCandidates([...files], {
			shuffleMode: "release_shuffle",
			loopMode: "release",
			avoidFiles: avoid,
			onResetPlayed: () => (reset = true),
			random: () => 0,
		});
		expect(reset).toBe(true);
		expect(looped?.name).toBe("01 a.mp3");
	});

	test("a preferred file always wins", () => {
		expect(pickTrackFromCandidates([...files], { preferredFilename: "03 c.mp3", shuffleMode: "radio" })?.name).toBe("03 c.mp3");
	});
});
