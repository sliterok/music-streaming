import { describe, expect, test } from "bun:test";
import { normalizeGenreQuery } from "../src/server/db.ts";
import { normalizeGenreList, normalizeGenreString } from "../src/server/genres.ts";
import { parseMagnet, parseTopicTitle, parseYears } from "../src/server/import-magnets.ts";
import {
	cleanFilenameDate,
	enhanceMagnet,
	isPlayableAudio,
	normalizeFilePath,
	parseTrackFilename,
	pickTrackFromCandidates,
	scoreCoverFile,
	sortFileEntries,
	trackFileKey,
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

	test("multi-folder collections with identical track filenames advance, shuffle, and pick by full path", () => {
		const collection = [
			"Collection/[1994] Mind Of A Lunatic (Vinyl)/01 Mind Of A Lunatic.mp3",
			"Collection/[1994] Mind Of A Lunatic (Vinyl)/02 We're Coming Down.mp3",
			"Collection/[1994] Mind Of A Lunatic (Vinyl)/03 1-2-3-4 !!!.mp3",
			"Collection/[1994] Mind Of A Lunatic (WEB 2014)/01 Mind Of A Lunatic.mp3",
			"Collection/[1994] Mind Of A Lunatic (WEB 2014)/02 We're Coming Down.mp3",
			"Collection/[1994] Mind Of A Lunatic (WEB 2014)/03 1-2-3-4 !!!.mp3",
		].map((p, i) => ({ name: p.split("/").pop() ?? p, path: p, length: 5_000_000 + i * 1_000_000 }));

		// Sequential walk visits all 6 files without looping back to folder 1 on duplicate basenames.
		const walked: string[] = [];
		let cur = pickTrackFromCandidates([...collection], { shuffleMode: "sequential" });
		while (cur && walked.length < 10) {
			walked.push(trackFileKey(cur));
			cur = pickTrackFromCandidates([...collection], {
				shuffleMode: "sequential",
				currentFilename: trackFileKey(cur),
			});
		}
		expect(walked).toEqual(collection.map((f) => f.path));

		// Release loop wraps from WEB 2014 track 3 back to Vinyl track 1.
		expect(
			pickTrackFromCandidates([...collection], {
				shuffleMode: "sequential",
				loopMode: "release",
				currentFilename: collection[5]?.path,
			})?.path,
		).toBe(collection[0]?.path);

		// Preferred file selects the exact variant using POSIX, Windows, or relative paths.
		expect(
			pickTrackFromCandidates([...collection], {
				preferredFilename: "Collection\\[1994] Mind Of A Lunatic (WEB 2014)\\01 Mind Of A Lunatic.mp3",
			})?.path,
		).toBe(collection[3]?.path);
		expect(
			pickTrackFromCandidates([...collection], {
				preferredFilename: "[1994] Mind Of A Lunatic (WEB 2014)/02 We're Coming Down.mp3",
			})?.path,
		).toBe(collection[4]?.path);

		// Release shuffle visits all 6 variants across both folders when tracking path keys.
		const played = new Set<string>();
		const shuffled: string[] = [];
		for (let i = 0; i < 6; i++) {
			const picked = pickTrackFromCandidates([...collection], {
				shuffleMode: "release_shuffle",
				avoidFiles: played,
				random: () => 0,
			});
			expect(picked).not.toBeNull();
			if (!picked) break;
			const key = trackFileKey(picked);
			played.add(key);
			shuffled.push(key);
		}
		expect(shuffled).toEqual(collection.map((f) => f.path));
		expect(
			pickTrackFromCandidates([...collection], { shuffleMode: "release_shuffle", avoidFiles: played }),
		).toBeNull();

		// A root-level file sharing a basename with a nested file does not hide the nested file.
		const rootAndNested = [
			{ name: "01.mp3", path: "01.mp3", length: 1000 },
			{ name: "01.mp3", path: "Bonus/01.mp3", length: 2000 },
		];
		expect(
			pickTrackFromCandidates([...rootAndNested], {
				shuffleMode: "release_shuffle",
				avoidFiles: new Set(["01.mp3"]),
				random: () => 0,
			})?.path,
		).toBe("Bonus/01.mp3");
		expect(normalizeFilePath(".\\A\\\\B\\01.mp3")).toBe("A/B/01.mp3");
	});
});
