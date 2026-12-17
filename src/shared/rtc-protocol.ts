/**
 * Wire protocol spoken over the Master → Slave WebRTC DataChannel.
 *
 * Control messages are JSON strings. Audio and cover bytes travel as binary
 * frames: a 4-byte big-endian request id followed by the payload, so the slave
 * can route chunks without per-chunk JSON.
 *
 * Version 2: the slave asks for byte ranges of a track (`get-range`) instead of
 * whole files, so playback starts after the first few hundred KiB, seeking only
 * fetches what is needed and a skipped track stops costing bandwidth at once.
 */
import type {
	EngineStatus,
	LoopMode,
	PlaybackReport,
	ReleaseFilesPayload,
	ReleaseRef,
	ShuffleMode,
	TrackInfo,
} from "./types.ts";

/** JSON control traffic: hello, RPC, status pushes and transfer requests. */
export const RTC_CONTROL_LABEL = "torrent-radio";
/** Bulk traffic: transfer headers (JSON) and binary frames, kept in order. */
export const RTC_DATA_LABEL = "torrent-radio-data";
export const RTC_PROTOCOL_VERSION = 2;
/** Payload bytes per binary frame. 16 KiB is safe across every SCTP stack. */
export const RTC_CHUNK_BYTES = 16 * 1024;
export const RTC_FRAME_HEADER_BYTES = 4;
/** Sender pauses once this much data is queued on the data channel. */
export const RTC_BUFFER_HIGH_WATER = 512 * 1024;
export const RTC_BUFFER_LOW_WATER = 128 * 1024;
/** Largest byte range one `get-range` may ask for. */
export const RTC_MAX_RANGE_BYTES = 8 * 1024 * 1024;

/** Transfer priorities: lower numbers are sent first (strictly). */
/** The bytes a playing track is waiting for right now. */
export const PRIORITY_PLAYBACK = 0;
/** Read-ahead of the playing track. */
export const PRIORITY_READAHEAD = 1;
/** Head of the next track, and covers. */
export const PRIORITY_PRELOAD = 2;
/** Whole-file prefetch for devices that cannot stream. */
export const PRIORITY_BACKGROUND = 3;

export interface RpcParams {
	status: undefined;
	files: undefined;
	candidates: {
		releases: ReleaseRef[];
		replace?: boolean;
		shuffleMode?: ShuffleMode;
		loopMode?: LoopMode;
	};
	modes: { shuffleMode?: ShuffleMode; loopMode?: LoopMode };
	skip: undefined;
	skipRelease: undefined;
	play: { release: ReleaseRef; filename?: string | null };
	inspect: { release: ReleaseRef };
	ack: { deadReleaseIds?: number[]; discoveredTorrentIds?: number[] };
	claim: { deviceId: string; deviceName: string };
	progress: PlaybackReport;
	trackInfo: { slotId: number };
}

export interface RpcResults {
	status: EngineStatus;
	files: ReleaseFilesPayload;
	candidates: EngineStatus;
	modes: EngineStatus;
	skip: EngineStatus;
	skipRelease: EngineStatus;
	play: EngineStatus;
	inspect: ReleaseFilesPayload;
	ack: { ok: true };
	claim: EngineStatus;
	progress: { ok: true };
	trackInfo: TrackInfo;
}

export type RpcMethod = keyof RpcParams;

export const RPC_METHODS: readonly RpcMethod[] = [
	"status",
	"files",
	"candidates",
	"modes",
	"skip",
	"skipRelease",
	"play",
	"inspect",
	"ack",
	"claim",
	"progress",
	"trackInfo",
];

export type TransferKind = "range" | "cover";

export type SlaveToMasterMessage =
	| { t: "hello"; version: number; deviceName: string }
	| { t: "rpc"; id: number; m: RpcMethod; p?: unknown }
	/** Bytes `start..end` (inclusive) of a slot's audio file. */
	| { t: "get-range"; rid: number; slotId: number; start: number; end: number; prio: number }
	| { t: "get-cover"; rid: number; slotId: number; torrentId: number | null; folder: string }
	| { t: "cancel"; rid: number };

export type MasterToSlaveMessage =
	| { t: "welcome"; version: number; masterName: string }
	| { t: "status"; s: EngineStatus }
	| { t: "rpc-res"; id: number; ok: true; r: unknown }
	| { t: "rpc-res"; id: number; ok: false; e: string }
	/** Sent on the data channel before a transfer's first frame. */
	| { t: "tx-begin"; rid: number; size: number; mime: string }
	| { t: "tx-end"; rid: number; bytes: number }
	| { t: "tx-error"; rid: number; e: string };

export function encodeFrame(rid: number, payload: Uint8Array): Uint8Array {
	const frame = new Uint8Array(RTC_FRAME_HEADER_BYTES + payload.byteLength);
	new DataView(frame.buffer).setUint32(0, rid >>> 0, false);
	frame.set(payload, RTC_FRAME_HEADER_BYTES);
	return frame;
}

export function decodeFrame(data: ArrayBuffer | Uint8Array): { rid: number; payload: Uint8Array } | null {
	const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
	if (bytes.byteLength < RTC_FRAME_HEADER_BYTES) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return {
		rid: view.getUint32(0, false),
		payload: bytes.subarray(RTC_FRAME_HEADER_BYTES),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUint(value: unknown): value is number {
	return Number.isInteger(value) && (value as number) >= 0;
}

export function parseSlaveMessage(raw: string): SlaveToMasterMessage | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || typeof parsed.t !== "string") return null;
	switch (parsed.t) {
		case "hello":
			return {
				t: "hello",
				version: Number(parsed.version) || 0,
				deviceName: String(parsed.deviceName ?? "").slice(0, 80),
			};
		case "rpc":
			if (typeof parsed.id !== "number" || !RPC_METHODS.includes(parsed.m as RpcMethod)) return null;
			return { t: "rpc", id: parsed.id, m: parsed.m as RpcMethod, p: parsed.p };
		case "get-range": {
			const { rid, slotId, start, end } = parsed;
			if (!isUint(rid) || !isUint(slotId) || !isUint(start) || !isUint(end) || end < start) return null;
			if (end - start + 1 > RTC_MAX_RANGE_BYTES) return null;
			const prio = isUint(parsed.prio) ? Math.min(PRIORITY_BACKGROUND, parsed.prio) : PRIORITY_PLAYBACK;
			return { t: "get-range", rid, slotId, start, end, prio };
		}
		case "get-cover":
			if (!isUint(parsed.rid) || !isUint(parsed.slotId)) return null;
			return {
				t: "get-cover",
				rid: parsed.rid,
				slotId: parsed.slotId,
				torrentId: Number.isInteger(parsed.torrentId) ? Number(parsed.torrentId) : null,
				folder: typeof parsed.folder === "string" ? parsed.folder.slice(0, 500) : "",
			};
		case "cancel":
			if (!isUint(parsed.rid)) return null;
			return { t: "cancel", rid: parsed.rid };
		default:
			return null;
	}
}

export function parseMasterMessage(raw: string): MasterToSlaveMessage | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || typeof parsed.t !== "string") return null;
	switch (parsed.t) {
		case "welcome":
		case "status":
		case "rpc-res":
		case "tx-begin":
		case "tx-end":
		case "tx-error":
			return parsed as unknown as MasterToSlaveMessage;
		default:
			return null;
	}
}

/** libdatachannel and browsers disagree on the optional `a=` prefix. */
export function normalizeCandidateLine(candidate: string): string {
	return candidate.startsWith("a=") ? candidate.slice(2) : candidate;
}

export function describeDevice(userAgent: string): string {
	const ua = String(userAgent || "");
	if (!ua) return "Remote Browser";
	let os = "Device";
	if (/iPhone/i.test(ua)) os = "iPhone";
	else if (/iPad/i.test(ua)) os = "iPad";
	else if (/Android/i.test(ua)) os = "Android";
	else if (/Macintosh|Mac OS X/i.test(ua)) os = "macOS";
	else if (/Windows/i.test(ua)) os = "Windows";
	else if (/Linux/i.test(ua)) os = "Linux";

	let browser = "Browser";
	if (/Edg\//i.test(ua)) browser = "Edge";
	else if (/Firefox\//i.test(ua)) browser = "Firefox";
	else if (/Chrome\//i.test(ua)) browser = "Chrome";
	else if (/Safari\//i.test(ua)) browser = "Safari";

	return `${os} · ${browser}`;
}
