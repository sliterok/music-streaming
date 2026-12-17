/**
 * End-to-end Master → Slave path: real VDS signaling + session auth, the
 * desktop MasterRelay (node-datachannel) and a node-datachannel peer playing
 * the browser's role. Checks RPC, status pushes and chunked transfers.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { PeerConnection, type DataChannel } from "node-datachannel";
import type { LocalP2PEngine } from "../src/engine/local-engine.ts";
import { MasterRelay } from "../src/engine/master-relay.ts";
import { statements } from "../src/server/db.ts";
import { createVdsHttpServer } from "../src/server/server.ts";
import { signUserSessionToken } from "../src/server/signaling.ts";
import {
	RTC_CONTROL_LABEL,
	RTC_DATA_LABEL,
	decodeFrame,
	parseMasterMessage,
	type MasterToSlaveMessage,
} from "../src/shared/rtc-protocol.ts";
import type { EngineStatus } from "../src/shared/types.ts";

const TRACK_BYTES = 300 * 1024 + 123;
const COVER_BYTES = 70 * 1024;
const track = Buffer.alloc(TRACK_BYTES, 0).map((_, i) => i % 251);
const cover = Buffer.alloc(COVER_BYTES, 7);

function fakeStatus(): EngineStatus {
	return {
		slotId: 11,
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
		shuffleMode: "radio",
		loopMode: "off",
		trackDir: "",
		hasSlot: true,
		lastError: null,
		activeDeviceId: null,
		activeDeviceName: null,
		events: { deadReleaseIds: [], discoveredFiles: [] },
	};
}

const claims: Array<{ deviceId: unknown; deviceName: unknown }> = [];
const engine = {
	getStatus: () => fakeStatus(),
	claimPlayback: (input: { deviceId: unknown; deviceName: unknown }) => {
		claims.push(input);
		return { ...fakeStatus(), activeDeviceId: String(input.deviceId), activeDeviceName: String(input.deviceName) };
	},
	getCoverArt: async () => ({ buffer: cover, mime: "image/png" }),
	getSlotForStream: (slotId: number) =>
		slotId === 11
			? {
					torrent: { destroyed: false },
					file: { name: "01 - Fake Artist - Fake Track.mp3", length: TRACK_BYTES, createReadStream: () => Readable.from([track.subarray(0, 100_000), track.subarray(100_000)]) },
				}
			: null,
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

describe("remote streaming", () => {
	test("the desktop joins its account's signaling room", () => {
		expect(master.available).toBe(true);
		expect(master.getStatus().state).toBe("online");
	});

	test("a slave links over WebRTC, calls RPCs and receives chunked transfers", async () => {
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
		const controlMessages: MasterToSlaveMessage[] = [];
		const dataMessages: MasterToSlaveMessage[] = [];
		const frames = new Map<number, Buffer[]>();
		control.onMessage((msg) => {
			const parsed = typeof msg === "string" ? parseMasterMessage(msg) : null;
			if (parsed) controlMessages.push(parsed);
		});
		data.onMessage((msg) => {
			if (typeof msg === "string") {
				const parsed = parseMasterMessage(msg);
				if (parsed) dataMessages.push(parsed);
				return;
			}
			const frame = decodeFrame(new Uint8Array(msg as ArrayBuffer));
			if (!frame) return;
			const list = frames.get(frame.tx) ?? [];
			list.push(Buffer.from(frame.payload));
			frames.set(frame.tx, list);
		});
		await waitForOpen(control);
		await waitForOpen(data);

		control.sendMessage(JSON.stringify({ t: "hello", version: 1, deviceName: "Test Phone" }));
		await waitFor(() => controlMessages.some((m) => m.t === "welcome") && controlMessages.some((m) => m.t === "status"));
		expect(controlMessages.find((m) => m.t === "welcome")).toMatchObject({ masterName: "Test Desktop" });

		control.sendMessage(JSON.stringify({ t: "rpc", id: 1, m: "claim", p: { deviceId: "phone-1", deviceName: "Test Phone" } }));
		await waitFor(() => controlMessages.some((m) => m.t === "rpc-res" && m.id === 1));
		const claim = controlMessages.find((m) => m.t === "rpc-res" && m.id === 1);
		expect(claim).toMatchObject({ ok: true, r: { activeDeviceId: "phone-1" } });
		expect(claims.at(-1)).toMatchObject({ deviceId: "phone-1" });

		control.sendMessage(JSON.stringify({ t: "rpc", id: 2, m: "skip" }));
		await waitFor(() => controlMessages.some((m) => m.t === "rpc-res" && m.id === 2));
		expect(controlMessages.find((m) => m.t === "rpc-res" && m.id === 2)).toMatchObject({ ok: false });

		control.sendMessage(JSON.stringify({ t: "get-track", slotId: 11 }));
		control.sendMessage(JSON.stringify({ t: "get-cover", slotId: 11, torrentId: 5, folder: "" }));
		await waitFor(() => dataMessages.filter((m) => m.t === "tx-end").length === 2, 15_000);

		for (const end of dataMessages.filter((m) => m.t === "tx-end")) {
			if (end.t !== "tx-end") continue;
			const begin = dataMessages.find((m) => m.t === "tx-begin" && m.tx === end.tx);
			const bytes = Buffer.concat(frames.get(end.tx) ?? []);
			expect(bytes.length).toBe(end.bytes);
			if (begin?.t === "tx-begin" && begin.kind === "track") {
				expect(begin.size).toBe(TRACK_BYTES);
				expect(bytes.equals(track)).toBe(true);
			} else {
				expect(bytes.equals(cover)).toBe(true);
			}
		}

		const listed = master.getStatus().slaves;
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ deviceName: "Test Phone", transportPath: "direct" });

		control.sendMessage(JSON.stringify({ t: "get-track", slotId: 999 }));
		await waitFor(() => dataMessages.some((m) => m.t === "tx-error"));
		expect(dataMessages.find((m) => m.t === "tx-error")).toMatchObject({ slotId: 999, kind: "track" });

		ws.close();
		pc.close();
	}, 30_000);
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
