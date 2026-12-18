/**
 * End-to-end Master → Slave path: real VDS signaling + session auth, the
 * desktop MasterRelay (node-datachannel) and a node-datachannel peer playing
 * the browser's role. Checks RPC, status pushes and ranged transfers
 * (priorities, cancellation, errors).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { PeerConnection, type DataChannel } from "node-datachannel";
import type { LocalP2PEngine } from "../src/engine/local-engine.ts";
import { MasterRelay, isOutranked, type RankedTransfer } from "../src/engine/master-relay.ts";
import { statements } from "../src/server/db.ts";
import { createVdsHttpServer } from "../src/server/server.ts";
import { signUserSessionToken } from "../src/server/signaling.ts";
import {
	PRIORITY_PLAYBACK,
	PRIORITY_PRELOAD,
	RTC_CONTROL_LABEL,
	RTC_DATA_LABEL,
	RTC_PROTOCOL_VERSION,
	decodeFrame,
	parseMasterMessage,
	type MasterToSlaveMessage,
} from "../src/shared/rtc-protocol.ts";
import type { EngineStatus } from "../src/shared/types.ts";

const TRACK_BYTES = 300 * 1024 + 123;
const BIG_BYTES = 3 * 1024 * 1024 + 77;
const COVER_BYTES = 70 * 1024;

function pattern(size: number, byteAt: (i: number) => number): Buffer {
	const buf = Buffer.alloc(size);
	for (let i = 0; i < size; i++) buf[i] = byteAt(i);
	return buf;
}

const track = pattern(TRACK_BYTES, (i) => i % 251);
const big = pattern(BIG_BYTES, (i) => (i * 7) % 253);
const cover = Buffer.alloc(COVER_BYTES, 7);
const TRACK_SLOT = 11;
const BIG_SLOT = 12;
/** A slot whose swarm never delivers: reads block until cancelled. */
const STALLED_SLOT = 13;

function fakeStatus(): EngineStatus {
	return {
		slotId: TRACK_SLOT,
		dbId: 5,
		title: "Fake Release",
		releaseTitle: "Fake Release",
		trackTitle: "Fake Track",
		trackArtist: "Fake Artist",
		filename: "01 - Fake Artist - Fake Track.mp3",
		magnet: null,
		genre: null,
		year: null,
		year_start: null,
		year_end: null,
		peers: 3,
		downloadSpeed: 0,
		uploadSpeed: 0,
		progress: 100,
		nextTrackReady: false,
		nextSlotId: null,
		next: null,
		isInitializing: false,
		candidateCount: 5,
		shuffleMode: "sequential",
		loopMode: "off",
		trackDir: "",
		hasSlot: true,
		lastError: null,
		activeDeviceId: null,
		activeDeviceName: null,
		playback: null,
		events: { deadReleaseIds: [], discoveredFiles: [] },
	};
}

/** Like WebTorrent: `end` is inclusive and `end: 0` means "to the end". */
function sliceStream(data: Buffer, opts: { start?: number; end?: number } = {}, chunk = 64 * 1024): Readable {
	const start = opts.start ?? 0;
	const end = opts.end && opts.end < data.length ? opts.end : data.length - 1;
	const pieces: Buffer[] = [];
	for (let at = start; at <= end; at += chunk) pieces.push(data.subarray(at, Math.min(end + 1, at + chunk)));
	return Readable.from(pieces);
}

let stalledDestroyed = 0;
const claims: Array<{ deviceId: unknown; deviceName: unknown }> = [];
const reports: unknown[] = [];
const fakeFile = (name: string, data: Buffer) => ({
	torrent: { destroyed: false },
	file: { name, length: data.length, createReadStream: (opts?: { start?: number; end?: number }) => sliceStream(data, opts) },
});
const engine = {
	getStatus: () => fakeStatus(),
	claimPlayback: (input: { deviceId: unknown; deviceName: unknown }) => {
		claims.push(input);
		return { ...fakeStatus(), activeDeviceId: String(input.deviceId), activeDeviceName: String(input.deviceName) };
	},
	skipRelease: async () => ({ ...fakeStatus(), slotId: 99, title: "Other Release" }),
	reportPlayback: (input: unknown) => {
		reports.push(input);
		return { ok: true };
	},
	getTrackInfo: (slotId: unknown) => {
		if (slotId !== TRACK_SLOT) throw new Error("Track is no longer available on the desktop");
		return { slotId: TRACK_SLOT, size: TRACK_BYTES, mime: "audio/mpeg", name: "01 - Fake Artist - Fake Track.mp3" };
	},
	getCoverArt: async () => ({ buffer: cover, mime: "image/png" }),
	getSlotForStream: (slotId: number) => {
		if (slotId === TRACK_SLOT) return fakeFile("01 - Fake Artist - Fake Track.mp3", track);
		if (slotId === BIG_SLOT) return fakeFile("Long Mix.flac", big);
		if (slotId === STALLED_SLOT) {
			return {
				torrent: { destroyed: false },
				file: {
					name: "Stalled.mp3",
					length: 10_000_000,
					createReadStream: () =>
						new Readable({
							read() {},
							destroy(_err, cb) {
								stalledDestroyed++;
								cb(null);
							},
						}),
				},
			};
		}
		return null;
	},
} as unknown as LocalP2PEngine;

const server = createVdsHttpServer();
let base = "";
let master: MasterRelay;
let token = "";

beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const user = statements.findOrCreateGitHubUser({
		githubId: "remote-test",
		email: "remote-test@github.dev",
		displayName: "remote-test",
		avatarUrl: "",
	});
	token = signUserSessionToken(user.id);
	master = new MasterRelay({ engine, vdsUrl: base, deviceName: "Test Desktop" });
	master.setSession(token);
	for (let i = 0; i < 50 && master.getStatus().state !== "online"; i++) await Bun.sleep(100);
});

afterAll(async () => {
	await master?.destroy();
	server.closeAllConnections?.();
	server.close();
});

interface Slave {
	pc: PeerConnection;
	control: DataChannel;
	data: DataChannel;
	controlMessages: MasterToSlaveMessage[];
	dataMessages: MasterToSlaveMessage[];
	frames: Map<number, Buffer[]>;
	/** Order in which transfers ended. */
	ended: number[];
	rpc(id: number, m: string, p?: unknown): Promise<MasterToSlaveMessage>;
	send(message: Record<string, unknown>): void;
	bytes(rid: number): Buffer;
	close(): void;
}

async function connectSlave(): Promise<Slave> {
	const ws = new WebSocket(`${base.replace("http", "ws")}/api/signal?role=slave&device=Test%20Phone`, {
		headers: { Authorization: `Bearer ${token}` },
	} as never);
	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = () => reject(new Error("signaling refused"));
	});

	const pc = new PeerConnection("test-slave", { iceServers: [] });
	const remoteCandidates: Array<{ candidate: string; mid: string }> = [];
	let answered = false;
	ws.onmessage = (ev) => {
		const msg = JSON.parse(String(ev.data));
		if (msg.type === "rtc-answer") {
			pc.setRemoteDescription(msg.sdp, "answer");
			answered = true;
			for (const c of remoteCandidates.splice(0)) pc.addRemoteCandidate(c.candidate, c.mid);
		} else if (msg.type === "rtc-candidate") {
			if (answered) pc.addRemoteCandidate(msg.candidate, msg.sdpMid);
			else remoteCandidates.push({ candidate: msg.candidate, mid: msg.sdpMid });
		}
	};
	pc.onLocalDescription((sdp, type) => {
		if (type === "offer") ws.send(JSON.stringify({ type: "rtc-offer", sdp }));
	});
	pc.onLocalCandidate((candidate, mid) => ws.send(JSON.stringify({ type: "rtc-candidate", candidate, sdpMid: mid })));

	const control = pc.createDataChannel(RTC_CONTROL_LABEL);
	const data = pc.createDataChannel(RTC_DATA_LABEL);
	const slave: Slave = {
		pc,
		control,
		data,
		controlMessages: [],
		dataMessages: [],
		frames: new Map(),
		ended: [],
		send: (message) => control.sendMessage(JSON.stringify(message)),
		async rpc(id, m, p) {
			slave.send(p === undefined ? { t: "rpc", id, m } : { t: "rpc", id, m, p });
			await waitFor(() => slave.controlMessages.some((msg) => msg.t === "rpc-res" && msg.id === id));
			return slave.controlMessages.find((msg) => msg.t === "rpc-res" && msg.id === id) as MasterToSlaveMessage;
		},
		bytes: (rid) => Buffer.concat(slave.frames.get(rid) ?? []),
		close() {
			ws.close();
			try {
				control.close();
			} catch {}
			try {
				data.close();
			} catch {}
			try {
				pc.close();
			} catch {}
		},
	};
	control.onMessage((msg) => {
		const parsed = typeof msg === "string" ? parseMasterMessage(msg) : null;
		if (parsed) slave.controlMessages.push(parsed);
	});
	data.onMessage((msg) => {
		if (typeof msg === "string") {
			const parsed = parseMasterMessage(msg);
			if (!parsed) return;
			slave.dataMessages.push(parsed);
			if (parsed.t === "tx-end") slave.ended.push(parsed.rid);
			return;
		}
		const frame = decodeFrame(new Uint8Array(msg as ArrayBuffer));
		if (!frame) return;
		const list = slave.frames.get(frame.rid) ?? [];
		list.push(Buffer.from(frame.payload));
		slave.frames.set(frame.rid, list);
	});
	await waitForOpen(control);
	await waitForOpen(data);
	slave.send({ t: "hello", version: RTC_PROTOCOL_VERSION, deviceName: "Test Phone" });
	await waitFor(() => slave.controlMessages.some((m) => m.t === "welcome") && slave.controlMessages.some((m) => m.t === "status"));
	return slave;
}

describe("remote streaming", () => {
	let slave: Slave;

	beforeAll(async () => {
		slave = await connectSlave();
	}, 30_000);

	afterAll(() => slave?.close());

	test("the desktop joins its account's signaling room and greets slaves", () => {
		expect(master.available).toBe(true);
		expect(master.getStatus().state).toBe("online");
		expect(slave.controlMessages.find((m) => m.t === "welcome")).toMatchObject({
			masterName: "Test Desktop",
			version: RTC_PROTOCOL_VERSION,
		});
		const listed = master.getStatus().slaves;
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ deviceName: "Test Phone", transportPath: "direct" });
	});

	test("RPCs: claim, track info, playhead reports and next release", async () => {
		expect(await slave.rpc(1, "claim", { deviceId: "phone-1", deviceName: "Test Phone" })).toMatchObject({
			ok: true,
			r: { activeDeviceId: "phone-1" },
		});
		expect(claims.at(-1)).toMatchObject({ deviceId: "phone-1" });

		expect(await slave.rpc(2, "trackInfo", { slotId: TRACK_SLOT })).toMatchObject({
			ok: true,
			r: { slotId: TRACK_SLOT, size: TRACK_BYTES, mime: "audio/mpeg" },
		});
		expect(await slave.rpc(3, "trackInfo", { slotId: 404 })).toMatchObject({ ok: false });

		const report = { deviceId: "phone-1", slotId: TRACK_SLOT, position: 42.5, duration: 200, playing: true };
		expect(await slave.rpc(4, "progress", report)).toMatchObject({ ok: true });
		// The relay fills in the device's name for the engine.
		expect(reports.at(-1)).toMatchObject({ ...report, deviceName: "Test Phone" });

		expect(await slave.rpc(5, "skipRelease")).toMatchObject({ ok: true, r: { slotId: 99 } });
		// Methods the fake engine lacks fail cleanly instead of crashing the relay.
		expect(await slave.rpc(6, "skip")).toMatchObject({ ok: false });
	});

	test("byte ranges and covers arrive intact", async () => {
		slave.send({ t: "get-range", rid: 101, slotId: TRACK_SLOT, start: 0, end: 99_999, prio: PRIORITY_PLAYBACK });
		slave.send({ t: "get-range", rid: 102, slotId: TRACK_SLOT, start: 100_000, end: TRACK_BYTES - 1, prio: PRIORITY_PLAYBACK });
		slave.send({ t: "get-range", rid: 103, slotId: TRACK_SLOT, start: 0, end: 0, prio: PRIORITY_PLAYBACK });
		slave.send({ t: "get-cover", rid: 104, slotId: TRACK_SLOT, torrentId: 5, folder: "" });
		await waitFor(() => [101, 102, 103, 104].every((rid) => slave.ended.includes(rid)), 15_000);

		expect(Buffer.concat([slave.bytes(101), slave.bytes(102)]).equals(track)).toBe(true);
		// A one-byte range stays one byte (WebTorrent reads `end: 0` as "to the end").
		expect(slave.bytes(103)).toEqual(track.subarray(0, 1));
		expect(slave.bytes(104).equals(cover)).toBe(true);
		const begin = slave.dataMessages.find((m) => m.t === "tx-begin" && m.rid === 102);
		expect(begin).toMatchObject({ size: TRACK_BYTES - 100_000, mime: "audio/mpeg" });
		const end = slave.dataMessages.find((m) => m.t === "tx-end" && m.rid === 101);
		expect(end).toMatchObject({ bytes: 100_000 });

		// The Engine tab shows what is streaming to the device.
		expect(master.getStatus().slaves[0]?.currentTransfer).toMatchObject({ kind: "track", name: "01 - Fake Artist - Fake Track.mp3" });
	});

	test("concurrent transfers of different priorities both arrive intact", async () => {
		slave.send({ t: "get-range", rid: 201, slotId: BIG_SLOT, start: 0, end: BIG_BYTES - 1, prio: PRIORITY_PRELOAD });
		slave.send({ t: "get-range", rid: 202, slotId: BIG_SLOT, start: 1000, end: BIG_BYTES - 1, prio: PRIORITY_PLAYBACK });
		await waitFor(() => slave.ended.includes(201) && slave.ended.includes(202), 20_000);
		expect(slave.bytes(201).equals(big)).toBe(true);
		expect(slave.bytes(202).equals(big.subarray(1000))).toBe(true);
	}, 30_000);

	test("a cancelled transfer stops at once, even while the swarm stalls", async () => {
		slave.send({ t: "get-range", rid: 301, slotId: STALLED_SLOT, start: 0, end: 1_000_000, prio: PRIORITY_PLAYBACK });
		await waitFor(() => slave.dataMessages.some((m) => m.t === "tx-begin" && m.rid === 301));
		slave.send({ t: "cancel", rid: 301 });
		await waitFor(() => stalledDestroyed > 0);
		// The link keeps working for the next request.
		slave.send({ t: "get-range", rid: 302, slotId: TRACK_SLOT, start: 5, end: 10, prio: PRIORITY_PLAYBACK });
		await waitFor(() => slave.ended.includes(302));
		expect(slave.bytes(302)).toEqual(track.subarray(5, 11));
		expect(slave.ended).not.toContain(301);
		expect(slave.dataMessages.some((m) => m.t === "tx-error" && m.rid === 301)).toBe(false);
	});

	test("unknown slots and ranges past the end fail with an error", async () => {
		slave.send({ t: "get-range", rid: 401, slotId: 999, start: 0, end: 10, prio: PRIORITY_PLAYBACK });
		slave.send({ t: "get-range", rid: 402, slotId: TRACK_SLOT, start: TRACK_BYTES + 5, end: TRACK_BYTES + 10, prio: PRIORITY_PLAYBACK });
		await waitFor(() => [401, 402].every((rid) => slave.dataMessages.some((m) => m.t === "tx-error" && m.rid === rid)));
		expect(slave.dataMessages.find((m) => m.t === "tx-error" && m.rid === 401)).toMatchObject({
			e: "Track is no longer available on the desktop",
		});
	});
});

describe("transfer priority", () => {
	const job = (prio: number, extra: Partial<RankedTransfer> = {}): RankedTransfer => ({
		prio,
		cancelled: false,
		sending: false,
		awaitingSince: null,
		...extra,
	});

	test("a preload yields while playing audio is being sent or about to be", () => {
		const preload = job(PRIORITY_PRELOAD);
		expect(isOutranked(preload, [preload, job(PRIORITY_PLAYBACK, { sending: true })], 1000)).toBe(true);
		// Just asked for its next chunk (memory is quick): still ahead.
		expect(isOutranked(preload, [job(PRIORITY_PLAYBACK, { awaitingSince: 990 })], 1000)).toBe(true);
	});

	test("a transfer waiting on the swarm, cancelled or less urgent does not block", () => {
		const preload = job(PRIORITY_PRELOAD);
		expect(isOutranked(preload, [job(PRIORITY_PLAYBACK, { awaitingSince: 500 })], 1000)).toBe(false);
		expect(isOutranked(preload, [job(PRIORITY_PLAYBACK, { sending: true, cancelled: true })], 1000)).toBe(false);
		expect(isOutranked(preload, [job(PRIORITY_PRELOAD, { sending: true })], 1000)).toBe(false);
		expect(isOutranked(job(PRIORITY_PLAYBACK), [job(PRIORITY_PRELOAD, { sending: true })], 1000)).toBe(false);
	});
});

function waitForOpen(channel: DataChannel): Promise<void> {
	if (channel.isOpen()) return Promise.resolve();
	return new Promise((resolve) => channel.onOpen(() => resolve()));
}

async function waitFor(check: () => boolean, timeoutMs = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
		await Bun.sleep(25);
	}
}
