import { describe, expect, test } from "bun:test";
import { formatTrayStats } from "../src/bun/tray-format.ts";
import { formatBytes, formatRate, formatTime, formatYearRange } from "../src/client/lib/format.ts";
import { extractFolderYear, fileMatchesName, groupReleaseFiles } from "../src/client/lib/tracks.ts";
import { getHeightsForTrack, resolveZoomWindow } from "../src/client/lib/waveform.ts";
import { describeActiveFilter, isReleaseFavorite, isTrackFavorite } from "../src/client/state/app-state.ts";
import { Store, shallowEqual } from "../src/client/state/store.ts";
import { isOpenableExternalUrl } from "../src/engine/open-external.ts";
import {
	RTC_FRAME_HEADER_BYTES,
	decodeFrame,
	describeDevice,
	encodeFrame,
	normalizeCandidateLine,
	parseMasterMessage,
	parseSlaveMessage,
} from "../src/shared/rtc-protocol.ts";
import type { ActiveFilterState, AudioFileEntry, FavoriteItem } from "../src/shared/types.ts";

describe("rtc protocol", () => {
	test("binary frames round-trip the transfer id and payload", () => {
		const payload = new Uint8Array([1, 2, 3, 250, 255]);
		const frame = encodeFrame(0xfedcba98, payload);
		expect(frame.byteLength).toBe(RTC_FRAME_HEADER_BYTES + payload.byteLength);
		const decoded = decodeFrame(frame.buffer as ArrayBuffer);
		expect(decoded?.tx).toBe(0xfedcba98);
		expect(Array.from(decoded?.payload ?? [])).toEqual(Array.from(payload));
		expect(decodeFrame(new Uint8Array([1, 2]))).toBeNull();
	});

	test("decodes frames that are views into a larger buffer", () => {
		const frame = encodeFrame(7, new Uint8Array([9, 8, 7]));
		const padded = new Uint8Array(frame.byteLength + 10);
		padded.set(frame, 5);
		const decoded = decodeFrame(padded.subarray(5, 5 + frame.byteLength));
		expect(decoded?.tx).toBe(7);
		expect(Array.from(decoded?.payload ?? [])).toEqual([9, 8, 7]);
	});

	test("slave messages are validated and clamped", () => {
		expect(parseSlaveMessage("not json")).toBeNull();
		expect(parseSlaveMessage(JSON.stringify({ t: "rpc", id: 1, m: "rm -rf" }))).toBeNull();
		expect(parseSlaveMessage(JSON.stringify({ t: "rpc", id: "1", m: "status" }))).toBeNull();
		expect(parseSlaveMessage(JSON.stringify({ t: "rpc", id: 3, m: "skip" }))).toEqual({ t: "rpc", id: 3, m: "skip", p: undefined });
		expect(parseSlaveMessage(JSON.stringify({ t: "get-track", slotId: 1.5 }))).toBeNull();
		expect(parseSlaveMessage(JSON.stringify({ t: "cancel", slotId: 4, kind: "weird" }))).toEqual({ t: "cancel", slotId: 4, kind: "track" });
		const hello = parseSlaveMessage(JSON.stringify({ t: "hello", version: 1, deviceName: "x".repeat(500) }));
		expect(hello?.t === "hello" && hello.deviceName.length).toBe(80);
		const cover = parseSlaveMessage(JSON.stringify({ t: "get-cover", slotId: 2, torrentId: "nope", folder: 5 }));
		expect(cover).toEqual({ t: "get-cover", slotId: 2, torrentId: null, folder: "" });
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
			{ type: "release", torrent_id: 9, title: "Other" },
		] as FavoriteItem[];
		expect(isTrackFavorite(favs, "Rel", "a.mp3")).toBe(true);
		expect(isTrackFavorite(favs, "Nope", "a.mp3")).toBe(false);
		expect(isReleaseFavorite(favs, 9)).toBe(true);
		const filter = {
			genreConstructor: { conjunction: "AND", groups: [{ operator: "OR", genres: ["Acid", "Gabber"] }] },
			genres: [],
			genreMode: "OR",
			yearFrom: 1995,
			yearTo: null,
		} as ActiveFilterState;
		expect(describeActiveFilter(filter)).toBe("Station: Acid/Gabber (1995–…)");
		expect(describeActiveFilter(null)).toBe("Station: All Releases");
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
});
