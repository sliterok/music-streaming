import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { formatTrayStats, formatTrayTooltip } from "../src/bun/tray-format.ts";
import { escapeWinMenuLabel, prepareWinTrayMenu } from "../src/bun/win-tray-menu.ts";
import { formatBytes, formatRate, formatTime, formatYearRange } from "../src/client/lib/format.ts";
import {
	extractFolderYear,
	fileMatchesName,
	fileMatchesStatus,
	groupReleaseFiles,
	trackDisplayName,
	trackFolderLabel,
} from "../src/client/lib/tracks.ts";
import { getHeightsForTrack, resolveZoomWindow } from "../src/client/lib/waveform.ts";
import { describeActiveFilter, isReleaseFavorite, isTrackFavorite } from "../src/client/state/app-state.ts";
import { decadeState, decadesOf, rankGenres, toggleDecade } from "../src/client/lib/tuner.ts";
import { formatEra, isOpenStation, normalizeStationFilter, stationFilterKey } from "../src/shared/station-filter.ts";
import { Store, shallowEqual } from "../src/client/state/store.ts";
import { isOpenableExternalUrl } from "../src/engine/open-external.ts";
import {
	PRIORITY_BACKGROUND,
	RTC_FRAME_HEADER_BYTES,
	RTC_MAX_RANGE_BYTES,
	decodeFrame,
	describeDevice,
	encodeFrame,
	normalizeCandidateLine,
	parseMasterMessage,
	parseSlaveMessage,
} from "../src/shared/rtc-protocol.ts";
import type { ActiveFilterState, AudioFileEntry, FavoriteItem } from "../src/shared/types.ts";

describe("rtc protocol", () => {
	test("binary frames round-trip the request id and payload", () => {
		const payload = new Uint8Array([1, 2, 3, 250, 255]);
		const frame = encodeFrame(0xfedcba98, payload);
		expect(frame.byteLength).toBe(RTC_FRAME_HEADER_BYTES + payload.byteLength);
		const decoded = decodeFrame(frame.buffer as ArrayBuffer);
		expect(decoded?.rid).toBe(0xfedcba98);
		expect(Array.from(decoded?.payload ?? [])).toEqual(Array.from(payload));
		expect(decodeFrame(new Uint8Array([1, 2]))).toBeNull();
	});

	test("decodes frames that are views into a larger buffer", () => {
		const frame = encodeFrame(7, new Uint8Array([9, 8, 7]));
		const padded = new Uint8Array(frame.byteLength + 10);
		padded.set(frame, 5);
		const decoded = decodeFrame(padded.subarray(5, 5 + frame.byteLength));
		expect(decoded?.rid).toBe(7);
		expect(Array.from(decoded?.payload ?? [])).toEqual([9, 8, 7]);
	});

	test("slave messages are validated and clamped", () => {
		expect(parseSlaveMessage("not json")).toBeNull();
		expect(parseSlaveMessage(JSON.stringify({ t: "rpc", id: 1, m: "rm -rf" }))).toBeNull();
		expect(parseSlaveMessage(JSON.stringify({ t: "rpc", id: "1", m: "status" }))).toBeNull();
		expect(parseSlaveMessage(JSON.stringify({ t: "rpc", id: 3, m: "skip" }))).toEqual({ t: "rpc", id: 3, m: "skip", p: undefined });
		expect(parseSlaveMessage(JSON.stringify({ t: "rpc", id: 4, m: "skipRelease" }))?.t).toBe("rpc");
		// v1 whole-file requests are gone.
		expect(parseSlaveMessage(JSON.stringify({ t: "get-track", slotId: 1 }))).toBeNull();
		expect(parseSlaveMessage(JSON.stringify({ t: "cancel", rid: 4 }))).toEqual({ t: "cancel", rid: 4 });
		expect(parseSlaveMessage(JSON.stringify({ t: "cancel", rid: -1 }))).toBeNull();
		const hello = parseSlaveMessage(JSON.stringify({ t: "hello", version: 1, deviceName: "x".repeat(500) }));
		expect(hello?.t === "hello" && hello.deviceName.length).toBe(80);
		const cover = parseSlaveMessage(JSON.stringify({ t: "get-cover", rid: 9, slotId: 2, torrentId: "nope", folder: 5 }));
		expect(cover).toEqual({ t: "get-cover", rid: 9, slotId: 2, torrentId: null, folder: "" });
	});

	test("range requests are bounded and their priority clamped", () => {
		const range = (body: Record<string, unknown>) => parseSlaveMessage(JSON.stringify({ t: "get-range", rid: 1, slotId: 5, ...body }));
		expect(range({ start: 0, end: 1023, prio: 1 })).toEqual({ t: "get-range", rid: 1, slotId: 5, start: 0, end: 1023, prio: 1 });
		expect(range({ start: 10, end: 5 })).toBeNull();
		expect(range({ start: 0.5, end: 5 })).toBeNull();
		expect(range({ start: 0, end: RTC_MAX_RANGE_BYTES })).toBeNull();
		expect(range({ start: 0, end: 99, prio: 42 })).toMatchObject({ prio: PRIORITY_BACKGROUND });
		expect(range({ start: 0, end: 99 })).toMatchObject({ prio: 0 });
	});

	test("master messages accept known types only", () => {
		expect(parseMasterMessage(JSON.stringify({ t: "status", s: {} }))?.t).toBe("status");
		expect(parseMasterMessage(JSON.stringify({ t: "exec", cmd: "x" }))).toBeNull();
	});

	test("candidate lines lose the optional a= prefix", () => {
		expect(normalizeCandidateLine("a=candidate:1 1 UDP 1 10.0.0.1 5000 typ host")).toBe("candidate:1 1 UDP 1 10.0.0.1 5000 typ host");
		expect(normalizeCandidateLine("candidate:2")).toBe("candidate:2");
	});

	test("device names are derived from the user agent", () => {
		expect(describeDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1")).toBe("iPhone · Safari");
		expect(describeDevice("Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36")).toBe("Android · Chrome");
		expect(describeDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36 Edg/140.0")).toBe("Windows · Edge");
		expect(describeDevice("")).toBe("Remote Browser");
	});
});

describe("tray label", () => {
	test("formats speeds, swarm and remote devices", () => {
		const label = formatTrayStats({ downloadSpeed: 2.5 * 1024 * 1024, uploadSpeed: 512, peers: 12, seeds: 3, slaves: 2 });
		expect(label).toContain("12 peers / 3 seeds");
		expect(label).toContain("2 remote");
		expect(label).toContain("↑");
		expect(label).toContain("↓");
		expect(formatTrayStats({ downloadSpeed: 0, uploadSpeed: 0, peers: 0, seeds: 0, slaves: 0 })).not.toContain("remote");
	});

	test("formats and clamps the Windows tray tooltip", () => {
		expect(formatTrayTooltip("Torrent Radio", "↑ 0 KB/s  ↓ 0 KB/s")).toBe("Torrent Radio — ↑ 0 KB/s  ↓ 0 KB/s");
		expect(formatTrayTooltip("Torrent Radio", "")).toBe("Torrent Radio");
		const longTooltip = formatTrayTooltip("Torrent Radio", "x".repeat(200));
		expect(longTooltip.length).toBe(120);
		expect(longTooltip.endsWith("…")).toBe(true);
	});

	test("prepares Win32 tray menu entries with command IDs and escaped labels", () => {
		expect(escapeWinMenuLabel("Rock & Roll")).toBe("Rock && Roll");
		const { entries, actionsById } = prepareWinTrayMenu([
			{ type: "normal", label: "↑ 0 KB/s  ↓ 0 KB/s", action: "stats" },
			{ type: "divider" },
			{ type: "normal", label: "Hidden", action: "hidden", hidden: true },
			{ type: "normal", label: "Open & Focus", action: "open-app", checked: true },
			{ type: "normal", label: "Disabled", action: "noop", enabled: false },
			{ type: "separator" },
			{ type: "normal", label: "Quit", action: "quit" },
		]);
		expect(entries).toEqual([
			{ type: "item", id: 1001, label: "↑ 0 KB/s  ↓ 0 KB/s", enabled: true, checked: false },
			{ type: "separator" },
			{ type: "item", id: 1002, label: "Open && Focus", enabled: true, checked: true },
			{ type: "item", id: 1003, label: "Disabled", enabled: false, checked: false },
			{ type: "separator" },
			{ type: "item", id: 1004, label: "Quit", enabled: true, checked: false },
		]);
		expect(actionsById.get(1001)).toBe("stats");
		expect(actionsById.get(1002)).toBe("open-app");
		expect(actionsById.get(1003)).toBe("noop");
		expect(actionsById.get(1004)).toBe("quit");
	});
});

describe("external links", () => {
	test("only http(s) and magnet links reach the OS", () => {
		expect(isOpenableExternalUrl("magnet:?xt=urn:btih:abc")).toBe(true);
		expect(isOpenableExternalUrl("https://github.com/")).toBe(true);
		expect(isOpenableExternalUrl("file:///etc/passwd")).toBe(false);
		expect(isOpenableExternalUrl("javascript:alert(1)")).toBe(false);
		expect(isOpenableExternalUrl("C:\\Windows\\system32\\calc.exe")).toBe(false);
		expect(isOpenableExternalUrl(42)).toBe(false);
	});
});

describe("client helpers", () => {
	const file = (path: string, length = 1024): AudioFileEntry => ({ name: path.split("/").pop() ?? path, path, length });

	test("groups discographies by album folder in year order", () => {
		const groups = groupReleaseFiles([
			file("Artist - Discography/2003 - Later/01 - B.mp3"),
			file("Artist - Discography/1999 - First/02 - Two.mp3"),
			file("Artist - Discography/1999 - First/01 - One.mp3"),
			file("Artist - Discography/Bonus/10 - X.mp3"),
		]);
		expect(groups.map((g) => g.folder)).toEqual(["1999 - First", "2003 - Later", "Bonus"]);
		expect(groups[0]?.items.map((f) => f.name)).toEqual(["01 - One.mp3", "02 - Two.mp3"]);
	});

	test("a flat release stays in one group", () => {
		expect(groupReleaseFiles([file("Album/01.mp3"), file("Album/02.mp3")])).toHaveLength(1);
		expect(extractFolderYear("Live (2011)")).toBe(2011);
		expect(extractFolderYear("No year")).toBeNull();
		expect(fileMatchesName(file("A/b.mp3"), "b.mp3")).toBe(true);

		const vinyl = file("Collection/[1994] Mind Of A Lunatic (Vinyl)/01 Mind Of A Lunatic.mp3");
		const web = file("Collection/[1994] Mind Of A Lunatic (WEB 2014)/01 Mind Of A Lunatic.mp3");
		const webStatus = { filename: web.name, filePath: web.path };
		expect(fileMatchesStatus(vinyl, webStatus)).toBe(false);
		expect(fileMatchesStatus(web, webStatus)).toBe(true);
		expect(fileMatchesName(vinyl, web.path)).toBe(false);
		expect(fileMatchesName(web, web.path.replace(/\//g, "\\"))).toBe(true);
		expect(trackDisplayName(web.path)).toBe("01 Mind Of A Lunatic.mp3");
		expect(trackFolderLabel(web.path)).toBe("[1994] Mind Of A Lunatic (WEB 2014)");
		expect(trackFolderLabel("Album/01.mp3")).toBe("");
	});

	test("formatters", () => {
		expect(formatTime(75)).toBe("01:15");
		expect(formatTime(Number.NaN)).toBe("00:00");
		expect(formatYearRange(1995, 2002)).toBe("1995–2002");
		expect(formatYearRange(1997, 1997)).toBe("1997");
		expect(formatYearRange(null, null)).toBe("—");
		expect(formatBytes(1536 * 1024)).toBe("1.5 MB");
		expect(formatRate(2 * 1024 * 1024)).toBe("2.0 MB/s");
	});

	test("waveforms are deterministic and long mixes zoom", () => {
		expect(Array.from(getHeightsForTrack("seed", 32))).toEqual(Array.from(getHeightsForTrack("seed", 32)));
		expect(resolveZoomWindow(200, null, false)).toBe(200);
		expect(resolveZoomWindow(3600, null, true)).toBe(300);
		expect(resolveZoomWindow(3600, 120, false)).toBe(300);
	});

	test("favorites and the station chip", () => {
		const favs = [
			{ type: "track", filename: "a.mp3", title: "Rel", torrent_id: 1 },
			{ type: "track", filename: "Rel/WEB/01.mp3", title: "Rel", torrent_id: 1 },
			{ type: "release", torrent_id: 9, title: "Other" },
		] as FavoriteItem[];
		expect(isTrackFavorite(favs, "Rel", "a.mp3")).toBe(true);
		expect(isTrackFavorite(favs, "Rel", "a.mp3", "Rel/Vinyl/a.mp3")).toBe(true);
		expect(isTrackFavorite(favs, "Rel", "01.mp3", "Rel/WEB/01.mp3")).toBe(true);
		expect(isTrackFavorite(favs, "Rel", "01.mp3", "Rel/Vinyl/01.mp3")).toBe(false);
		expect(isTrackFavorite(favs, "Nope", "a.mp3")).toBe(false);
		expect(isReleaseFavorite(favs, 9)).toBe(true);
		// An older server reports only genres and an era.
		const legacy = {
			genreConstructor: { conjunction: "AND", groups: [{ operator: "OR", genres: ["Gabber", "Acid"] }] },
			genres: [],
			genreMode: "OR",
			yearFrom: 1995,
			yearTo: null,
		} as unknown as ActiveFilterState;
		expect(describeActiveFilter(legacy)).toBe("Station: Acid/Gabber · 1995–…");
		expect(describeActiveFilter(null)).toBe("Station: All Releases");

		const station = normalizeStationFilter({
			groups: [{ operator: "AND", genres: ["Techno", "Dub"] }],
			yearFrom: 1999,
			yearTo: 1990,
			excludeGenres: ["Minimal"],
			titleExclude: "live, remaster",
			likedOnly: true,
		});
		const active = { ...legacy, station } as ActiveFilterState;
		expect(describeActiveFilter(active)).toBe("Station: Dub+Techno · 1990s · liked · −Minimal · −“live” · −“remaster”");
		const preset = { id: 3, name: "Night drive", filter: { ...station, titleExclude: ["Remaster", "Live"] }, createdAt: 0, updatedAt: 0 };
		expect(describeActiveFilter(active, [preset])).toBe("Station: Night drive");
	});

	test("station filters normalize every stored shape to one canonical form", () => {
		const legacy = normalizeStationFilter({ genreConstructor: { conjunction: "or", groups: [{ genres: "House/Techno" }, null] }, year: 1997 });
		expect(legacy).toMatchObject({
			conjunction: "OR",
			groups: [{ operator: "OR", genres: ["House", "Techno"] }],
			yearFrom: 1997,
			yearTo: 1997,
			likedOnly: false,
		});
		// Titles keep their slashes; duplicates collapse case-insensitively; genres can't be both in and out.
		const terms = normalizeStationFilter({
			groups: [{ genres: ["Rock"] }],
			excludeGenres: ["rock", "Pop", "pop"],
			titleInclude: ["AC/DC", "ac/dc", "  Kino  "],
		});
		expect(terms.excludeGenres).toEqual(["Pop"]);
		expect(terms.titleInclude).toEqual(["AC/DC", "Kino"]);
		expect(stationFilterKey({ groups: [{ genres: ["B", "A"] }], yearFrom: "2001" })).toBe(
			stationFilterKey({ groups: [{ operator: "OR", genres: ["A", "B"] }, { genres: [] }], yearFrom: 2001, yearTo: undefined }),
		);
		expect(isOpenStation(normalizeStationFilter({ groups: [{ genres: [] }], yearFrom: "all" }))).toBe(true);
		expect(formatEra(1980, 1989)).toBe("1980s");
		expect(formatEra(null, 2004)).toBe("…–2004");
	});

	test("decade chips cover the catalog and genres rank by prefix, then size", () => {
		expect(decadesOf([1987, 2003, 1, 3000])).toEqual([1980, 1990, 2000]);
		expect(decadesOf([])).toHaveLength(7);
		const counts = [
			{ genre: "Acid House", count: 40 },
			{ genre: "House", count: 10 },
			{ genre: "Deep House", count: 90 },
			{ genre: "Techno", count: 500 },
		];
		expect(rankGenres(counts, "hou", new Set()).map((g) => g.genre)).toEqual(["House", "Deep House", "Acid House"]);
		expect(rankGenres(counts, "", new Set(["techno"])).map((g) => g.genre)).toEqual(["Deep House", "Acid House", "House"]);
	});

	test("decade chips grow, trim, narrow and clear one era", () => {
		expect(toggleDecade(1990, null, null)).toEqual({ yearFrom: 1990, yearTo: 1999 });
		expect(toggleDecade(1990, 1990, 1999)).toEqual({ yearFrom: null, yearTo: null });
		expect(toggleDecade(2000, 1990, 1999)).toEqual({ yearFrom: 1990, yearTo: 2009 });
		expect(toggleDecade(1970, 1990, 2009)).toEqual({ yearFrom: 1970, yearTo: 2009 });
		expect(toggleDecade(1970, 1970, 2009)).toEqual({ yearFrom: 1980, yearTo: 2009 });
		expect(toggleDecade(2000, 1980, 2009)).toEqual({ yearFrom: 1980, yearTo: 1999 });
		expect(toggleDecade(1990, 1980, 2009)).toEqual({ yearFrom: 1990, yearTo: 1999 });
		expect(toggleDecade(1990, 1993, 1997)).toEqual({ yearFrom: 1990, yearTo: 1999 });
		expect(decadeState(1990, 1993, 1997)).toBe("partial");
		expect(decadeState(1990, 1985, null)).toBe("full");
		expect(decadeState(1970, 1985, null)).toBe("none");
	});

	test("store notifies only on real changes", () => {
		const store = new Store({ a: 1, b: { c: 2 } });
		let calls = 0;
		store.subscribe(() => calls++);
		store.set({ a: 1 });
		store.set((s) => ({ b: s.b }));
		expect(calls).toBe(0);
		store.set({ a: 2 });
		expect(calls).toBe(1);
		expect(shallowEqual({ x: 1, y: "z" }, { x: 1, y: "z" })).toBe(true);
		expect(shallowEqual({ x: 1 }, { x: 2 })).toBe(false);
	});

	test("PWA manifest is valid and all declared icons exist", () => {
		const publicDir = path.resolve("src/client/public");
		const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, "manifest.webmanifest"), "utf8")) as {
			name: string;
			start_url: string;
			display: string;
			icons: Array<{ src: string; sizes: string; purpose?: string }>;
		};
		expect(manifest.name).toBe("Torrent Radio");
		expect(manifest.start_url).toBe("/");
		expect(manifest.display).toBe("standalone");
		expect(manifest.icons.some((i) => i.sizes === "192x192" && i.purpose === "any")).toBe(true);
		expect(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "maskable")).toBe(true);
		for (const icon of manifest.icons) {
			const rel = icon.src.replace(/^\/+/, "");
			expect(fs.existsSync(path.join(publicDir, rel))).toBe(true);
		}
		expect(fs.existsSync(path.join(publicDir, "apple-touch-icon.png"))).toBe(true);
	});
});
