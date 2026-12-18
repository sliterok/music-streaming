/**
 * LocalP2PEngine against torrents seeded by the same in-process WebTorrent
 * client: no DHT, trackers, NAT mapping or peers, and every piece lives in
 * memory (as in production), so no native file-store code runs either.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import MemoryChunkStore from "memory-chunk-store";
import WebTorrent, { type Torrent, type TorrentFile } from "webtorrent";
import { LocalP2PEngine, supportsNativeUtp } from "../src/engine/local-engine.ts";
import { SettingsStore } from "../src/engine/settings-store.ts";
import type { EngineStatus, ReleaseRef } from "../src/shared/types.ts";

const TRACKS = ["01 - One.mp3", "02 - Two.mp3", "03 - Three.mp3"];

let client: WebTorrent;
let engine: LocalP2PEngine;
const releases: ReleaseRef[] = [];

function bytes(size: number, seed: number): Buffer {
	const buf = Buffer.alloc(size);
	for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed) % 256;
	return buf;
}

async function seed(name: string, index: number): Promise<ReleaseRef> {
	const files = TRACKS.map((file, t) => Object.assign(bytes(48 * 1024 + t * 997, index * 10 + t), { name: file }));
	const magnet = await new Promise<string>((resolve) =>
		client.seed(files, { name, announce: [], store: MemoryChunkStore }, (torrent: Torrent) => resolve(torrent.magnetURI)),
	);
	return { id: index + 1, title: name, magnet, genre: "Test", year: 2000 + index, year_start: 2000 + index, year_end: 2000 + index };
}

async function until(check: () => boolean, timeoutMs = 8000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for the engine");
		await Bun.sleep(20);
	}
}

const status = (): EngineStatus => engine.getStatus();

beforeAll(async () => {
	client = new WebTorrent({
		dht: false,
		tracker: false,
		lsd: false,
		utp: false,
		natUpnp: false,
		natPmp: false,
		webSeeds: false,
		torrentPort: 0,
	} as never);
	for (const [i, name] of ["Artist - Alpha", "Artist - Beta", "Artist - Gamma", "Artist - Delta"].entries()) {
		releases.push(await seed(name, i));
	}
	engine = new LocalP2PEngine({ client, settings: new SettingsStore(null) });
});

afterAll(async () => {
	await engine?.destroy();
});

describe("local engine", () => {
	test("shuffle is off by default: a release plays in order", async () => {
		expect(engine.shuffleMode).toBe("sequential");
		const [alpha, beta, gamma] = releases;
		engine.enqueueCandidates([alpha, beta, gamma]);
		await until(() => status().hasSlot && status().nextTrackReady);
		expect(status()).toMatchObject({ dbId: 1, filename: TRACKS[0], next: { dbId: 1, filename: TRACKS[1] } });

		await engine.skip();
		expect(status()).toMatchObject({ dbId: 1, filename: TRACKS[1] });
	});

	test("next release leaves the release even with tracks left", async () => {
		await until(() => status().nextTrackReady);
		const before = status();
		const after = await engine.skipRelease();
		expect(after.dbId).not.toBe(before.dbId);
		expect(after).toMatchObject({ dbId: 2, filename: TRACKS[0] });
		await until(() => status().nextTrackReady);
		expect(status().next).toMatchObject({ dbId: 2, filename: TRACKS[1] });
	});

	test("a replaced queue drops the prefetched track and nothing stale comes back", async () => {
		const [, , , delta] = releases;
		engine.enqueueCandidates([delta], { replace: true });
		expect(status()).toMatchObject({ nextTrackReady: false, nextSlotId: null, candidateCount: 1 });
		const moved = await engine.skipRelease();
		expect(moved.dbId).toBe(4);
		// Give any in-flight prefetch from before the change time to land.
		await Bun.sleep(150);
		await until(() => status().nextTrackReady);
		expect(status().next?.dbId).toBe(4);
	});

	test("the playhead is shared, extrapolated, and only the playing device moves it", async () => {
		const current = status();
		const slotId = current.slotId as number;
		engine.claimPlayback({ deviceId: "phone", deviceName: "Phone" });
		engine.reportPlayback({ deviceId: "desktop", slotId, position: 99, duration: 200, playing: true });
		expect(status().playback).toBeNull();

		engine.reportPlayback({ deviceId: "phone", slotId, position: 10, duration: 200, playing: true });
		const first = status().playback;
		expect(first).toMatchObject({ slotId, deviceId: "phone", deviceName: "Phone", playing: true, duration: 200 });
		await Bun.sleep(120);
		expect(status().playback?.position).toBeGreaterThan(10.05);

		engine.reportPlayback({ deviceId: "phone", slotId, position: 12, duration: 200, playing: false });
		await Bun.sleep(60);
		expect(status().playback).toMatchObject({ position: 12, playing: false });

		// A report for another slot says nothing about the current one.
		engine.reportPlayback({ deviceId: "phone", slotId: slotId + 1, position: 3, duration: 200, playing: true });
		expect(status().playback).toBeNull();
	});

	test("a device that takes over inherits the playhead at once", async () => {
		const slotId = status().slotId as number;
		engine.claimPlayback({ deviceId: "phone", deviceName: "Phone" });
		engine.reportPlayback({ deviceId: "phone", slotId, position: 30, duration: 200, playing: true });
		await Bun.sleep(100);
		engine.claimPlayback({ deviceId: "desk", deviceName: "Desk" });
		const handedOver = status().playback;
		expect(handedOver).toMatchObject({ slotId, deviceId: "desk", deviceName: "Desk", playing: true });
		expect(handedOver?.position).toBeGreaterThan(30.05);
		// A late report from the device that lost playback can't drag the playhead back.
		engine.reportPlayback({ deviceId: "phone", slotId, position: 2, duration: 200, playing: false });
		expect(status().playback).toMatchObject({ deviceId: "desk", playing: true });
		// Claiming again from the same device changes nothing.
		const before = status().playback?.position ?? 0;
		engine.claimPlayback({ deviceId: "desk", deviceName: "Desk" });
		expect(status().playback?.position).toBeGreaterThanOrEqual(before);
	});

	test("track info describes a live slot and rejects unknown ones", () => {
		const slotId = status().slotId as number;
		expect(engine.getTrackInfo(slotId)).toMatchObject({ slotId, size: expect.any(Number), mime: "audio/mpeg", name: TRACKS[0] });
		expect(() => engine.getTrackInfo(123456789)).toThrow();
	});

	test("long mixes are only prefetched up to their head", () => {
		const calls: Array<[number, number, number | false | undefined]> = [];
		const selectWhole: string[] = [];
		const torrent = {
			destroyed: false,
			pieceLength: 1024 * 1024,
			select: (start: number, end: number, priority?: number | false) => calls.push([start, end, priority]),
		} as unknown as Torrent;
		const file = (name: string, length: number) =>
			({ name, length, _startPiece: 10, _endPiece: 10 + Math.ceil(length / (1024 * 1024)), select: () => selectWhole.push(name) }) as unknown as TorrentFile;
		const selectFile = (engine as unknown as { selectFile(t: Torrent, f: TorrentFile, scope: "full" | "head"): void }).selectFile.bind(engine);

		selectFile(torrent, file("mix.mp3", 300 * 1024 * 1024), "head");
		expect(selectWhole).toEqual([]);
		// 12 MiB of 1 MiB pieces from piece 10, plus the high-priority header.
		expect(calls).toEqual([
			[10, 21, undefined],
			[10, 12, 1],
		]);

		selectFile(torrent, file("track.mp3", 20 * 1024 * 1024), "head");
		selectFile(torrent, file("mix.mp3", 300 * 1024 * 1024), "full");
		expect(selectWhole).toEqual(["track.mp3", "mix.mp3"]);
	});

	test("disables native uTP on POSIX under Bun to avoid unsupported uv_udp_init", async () => {
		expect(supportsNativeUtp("linux", true)).toBe(false);
		expect(supportsNativeUtp("darwin", true)).toBe(false);
		expect(supportsNativeUtp("win32", true)).toBe(true);
		expect(supportsNativeUtp("linux", false)).toBe(true);
		expect(supportsNativeUtp("darwin", false)).toBe(true);

		const probe = new WebTorrent({
			dht: false,
			tracker: false,
			lsd: false,
			natUpnp: false,
			natPmp: false,
			webSeeds: false,
			utp: supportsNativeUtp(),
			torrentPort: 0,
		} as never);
		await new Promise<void>((resolve) => {
			if ((probe as unknown as { listening?: boolean }).listening) resolve();
			else probe.once("listening", () => resolve());
		});
		await new Promise<void>((resolve) => probe.destroy(() => resolve()));
	});
});
