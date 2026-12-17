import { PRIORITY_PLAYBACK, PRIORITY_PRELOAD, PRIORITY_READAHEAD } from "../../shared/rtc-protocol.ts";
import type { TrackInfo } from "../../shared/types.ts";

/**
 * Byte cache for tracks streamed from the desktop over WebRTC.
 *
 * The <audio> element reads a remote track through a service worker (see
 * remote-stream-sw.ts) as if it were an ordinary HTTP file. Every read lands
 * here: bytes come from fixed-size blocks that are fetched from the desktop
 * with ranged requests, only as far ahead of the playhead as the data policy
 * allows. Skipping a track therefore costs at most its read-ahead, and the next
 * track's first few hundred KiB can be preloaded so a skip starts instantly.
 */

export const BLOCK_BYTES = 256 * 1024;
/** Blocks per `get-range` request (1 MiB). */
const MAX_REQUEST_BLOCKS = 4;
/** Requests one reader keeps in flight: the block it waits for plus read-ahead. */
const MAX_READER_REQUESTS = 3;
/** Blocks kept behind a reader for short seeks back. */
const KEEP_BEHIND_BLOCKS = 4;
/** Players re-read headers on some seeks; these blocks are never trimmed. */
const HEADER_BLOCKS = 2;
/** Times a reader retries a failed request (after the link comes back). */
const READ_RETRIES = 3;
/** A dropped track whose reader never closed (an abandoned request) is freed after this. */
const RETIRED_READER_GRACE_MS = 30_000;

export interface TransferSink {
	/** Size and type of what follows (sent before the first bytes). */
	onBegin?(size: number, mime: string): void;
	onData(bytes: Uint8Array): void;
	onEnd(): void;
	onError(err: Error): void;
}

/** What the cache needs from the WebRTC link to the desktop. */
export interface RangeTransport {
	trackInfo(slotId: number): Promise<TrackInfo>;
	/** Streams bytes `start..end` (inclusive) of a slot's file; returns a cancel function. */
	requestRange(slotId: number, start: number, end: number, prio: number, sink: TransferSink): () => void;
	waitForLink(): Promise<void>;
}

export interface DataPolicy {
	saver: boolean;
	/** Audio kept buffered ahead of the playhead, in seconds of playback... */
	readAheadSec: number;
	/** ...but never less or more than these many bytes. */
	readAheadMinBytes: number;
	readAheadMaxBytes: number;
	/** Head of the next track fetched before it starts. */
	preloadBytes: number;
	/** Seconds before the current track ends when the next track's head is fetched (0: right away). */
	preloadLeadSec: number;
	cacheBudgetBytes: number;
	/** Without a service worker a track must arrive whole; prefetch the next one up to this size. */
	fullPrefetchMaxBytes: number;
}

const MB = 1024 * 1024;

export const NORMAL_POLICY: DataPolicy = {
	saver: false,
	readAheadSec: 60,
	readAheadMinBytes: 2 * MB,
	readAheadMaxBytes: 24 * MB,
	preloadBytes: 1.5 * MB,
	preloadLeadSec: 0,
	cacheBudgetBytes: 64 * MB,
	fullPrefetchMaxBytes: 48 * MB,
};

export const SAVER_POLICY: DataPolicy = {
	saver: true,
	readAheadSec: 20,
	readAheadMinBytes: 768 * 1024,
	readAheadMaxBytes: 6 * MB,
	preloadBytes: 512 * 1024,
	preloadLeadSec: 30,
	cacheBudgetBytes: 24 * MB,
	fullPrefetchMaxBytes: 0,
};

export interface MediaTransferSnapshot {
	slotId: number;
	name: string;
	/** Bytes received for this track since it was first requested. */
	bytes: number;
	size: number;
	/** `download`: the whole file must arrive before playback (no service worker). */
	mode: "stream" | "download";
}

interface BlockRequest {
	first: number;
	last: number;
	/** Block currently being filled. */
	next: number;
	owner: object;
	cancel: (() => void) | null;
	done: boolean;
}

class Block {
	readonly data: Uint8Array;
	filled = 0;
	complete = false;
	pending: BlockRequest | null;
	usedAt = Date.now();
	constructor(length: number, pending: BlockRequest) {
		this.data = new Uint8Array(length);
		this.pending = pending;
	}
}

class LinkLostError extends Error {}

export class RemoteTrack {
	readonly info: TrackInfo;
	readonly blockCount: number;
	private readonly blocks = new Map<number, Block>();
	private readonly requests = new Set<BlockRequest>();
	private waiters: Array<() => void> = [];
	received = 0;
	readers = 0;
	/** Dropped from the queue; disposed once its last reader closes. */
	retired = false;
	disposed = false;
	lastError: Error | null = null;
	readonly preloadOwner = {};
	private readonly transport: RangeTransport;
	private readonly onBytes: () => void;

	constructor(info: TrackInfo, transport: RangeTransport, onBytes: () => void) {
		this.info = info;
		this.transport = transport;
		this.onBytes = onBytes;
		this.blockCount = Math.max(1, Math.ceil(info.size / BLOCK_BYTES));
	}

	get slotId(): number {
		return this.info.slotId;
	}

	blockOf(position: number): number {
		return Math.floor(position / BLOCK_BYTES);
	}

	private blockLength(index: number): number {
		return Math.min(BLOCK_BYTES, this.info.size - index * BLOCK_BYTES);
	}

	/** Bytes held contiguously from `position`, without copying (null: not here yet). */
	available(position: number): Uint8Array | null {
		const index = this.blockOf(position);
		const block = this.blocks.get(index);
		if (!block) return null;
		const offset = position - index * BLOCK_BYTES;
		if (block.filled <= offset) return null;
		block.usedAt = Date.now();
		return block.data.subarray(offset, block.filled);
	}

	has(index: number): boolean {
		return this.blocks.get(index)?.complete === true;
	}

	isPending(index: number): boolean {
		return Boolean(this.blocks.get(index)?.pending);
	}

	/** Whether blocks first..last are all cached. */
	hasRange(first: number, last: number): boolean {
		for (let i = first; i <= Math.min(last, this.blockCount - 1); i++) if (!this.has(i)) return false;
		return true;
	}

	requestCount(owner: object): number {
		let count = 0;
		for (const req of this.requests) if (req.owner === owner) count++;
		return count;
	}

	/**
	 * Requests the missing blocks among first..last (cached and in-flight ones
	 * are skipped), at most `maxRequests` new requests for this owner.
	 */
	fetch(first: number, last: number, prio: (index: number) => number, owner: object, maxRequests = Infinity) {
		if (this.disposed) return;
		const end = Math.min(last, this.blockCount - 1);
		let budget = maxRequests - this.requestCount(owner);
		let i = Math.max(0, first);
		while (i <= end && budget > 0) {
			if (this.blocks.has(i)) {
				i++;
				continue;
			}
			let j = i;
			while (j + 1 <= end && j + 1 - i < MAX_REQUEST_BLOCKS && !this.blocks.has(j + 1)) j++;
			this.startRequest(i, j, prio(i), owner);
			budget--;
			i = j + 1;
		}
	}

	private startRequest(first: number, last: number, prio: number, owner: object) {
		const req: BlockRequest = { first, last, next: first, owner, cancel: null, done: false };
		for (let k = first; k <= last; k++) this.blocks.set(k, new Block(this.blockLength(k), req));
		this.requests.add(req);
		const start = first * BLOCK_BYTES;
		const end = Math.min(this.info.size, (last + 1) * BLOCK_BYTES) - 1;
		req.cancel = this.transport.requestRange(this.slotId, start, end, prio, {
			onData: (bytes) => this.onData(req, bytes),
			onEnd: () => this.finish(req, null),
			onError: (err) => this.finish(req, err),
		});
	}

	private onData(req: BlockRequest, bytes: Uint8Array) {
		if (req.done) return;
		let offset = 0;
		while (offset < bytes.byteLength && req.next <= req.last) {
			const block = this.blocks.get(req.next);
			if (!block || block.pending !== req) {
				this.cancelRequest(req);
				return;
			}
			const n = Math.min(block.data.byteLength - block.filled, bytes.byteLength - offset);
			block.data.set(bytes.subarray(offset, offset + n), block.filled);
			block.filled += n;
			offset += n;
			if (block.filled >= block.data.byteLength) {
				block.complete = true;
				block.pending = null;
				req.next++;
			}
		}
		this.received += bytes.byteLength;
		this.lastError = null;
		this.onBytes();
		this.notify();
	}

	private finish(req: BlockRequest, err: Error | null) {
		if (req.done) return;
		req.done = true;
		this.requests.delete(req);
		// Whatever the request did not complete becomes "missing" again.
		for (let k = req.next; k <= req.last; k++) {
			const block = this.blocks.get(k);
			if (block && block.pending === req) this.blocks.delete(k);
		}
		if (err) this.lastError = err;
		this.notify();
	}

	private cancelRequest(req: BlockRequest) {
		if (req.done) return;
		req.cancel?.();
		this.finish(req, null);
	}

	cancelOwned(owner: object) {
		for (const req of [...this.requests]) if (req.owner === owner) this.cancelRequest(req);
	}

	wait(): Promise<void> {
		return new Promise((resolve) => this.waiters.push(resolve));
	}

	notify() {
		const waiters = this.waiters;
		this.waiters = [];
		for (const resolve of waiters) resolve();
	}

	/** Drops cached blocks below `index` (except the headers). */
	trimBefore(index: number) {
		for (const [k, block] of this.blocks) {
			if (k >= HEADER_BLOCKS && k < index && block.complete) this.blocks.delete(k);
		}
	}

	bytesHeld(): number {
		let total = 0;
		for (const block of this.blocks.values()) total += block.data.byteLength;
		return total;
	}

	/** Frees cached blocks, oldest first, until `bytes` are released; returns what was freed. */
	evict(bytes: number, keepFrom = Infinity, keepTo = -1): number {
		const victims = [...this.blocks.entries()]
			.filter(([k, b]) => b.complete && (k < keepFrom || k > keepTo))
			.sort((a, b) => a[1].usedAt - b[1].usedAt);
		let freed = 0;
		for (const [k, block] of victims) {
			if (freed >= bytes) break;
			this.blocks.delete(k);
			freed += block.data.byteLength;
		}
		return freed;
	}

	dispose() {
		this.disposed = true;
		for (const req of [...this.requests]) this.cancelRequest(req);
		this.blocks.clear();
		this.notify();
	}
}

/** Sequential reader over one byte range of a track (one HTTP request of the media element). */
export class RemoteReader {
	readonly track: RemoteTrack;
	readonly start: number;
	/** Inclusive. */
	readonly end: number;
	private readonly media: RemoteMediaStore;
	private position: number;
	private closed = false;
	private readonly owner = {};

	constructor(media: RemoteMediaStore, track: RemoteTrack, start: number, end: number) {
		this.media = media;
		this.track = track;
		this.start = start;
		this.end = end;
		this.position = start;
		track.readers++;
	}

	get offset(): number {
		return this.position;
	}

	/** Up to `maxBytes` from the read position; null once the range is done. */
	async next(maxBytes: number): Promise<Uint8Array | null> {
		let retries = 0;
		for (;;) {
			if (this.closed || this.position > this.end) return null;
			if (this.track.disposed) throw new Error("This track is no longer playing");
			const chunk = this.track.available(this.position);
			if (chunk) {
				const n = Math.min(chunk.byteLength, maxBytes, this.end - this.position + 1);
				const out = chunk.slice(0, n);
				this.position += n;
				this.track.trimBefore(this.track.blockOf(this.position) - KEEP_BEHIND_BLOCKS);
				this.request();
				return out;
			}

			const allowed = this.media.allowedEnd(this.track, this.start);
			if (this.position > allowed) {
				await this.media.waitForPlayhead();
				continue;
			}
			this.request();
			const index = this.track.blockOf(this.position);
			if (!this.track.isPending(index) && this.track.lastError) {
				if (++retries > READ_RETRIES) throw this.track.lastError;
				const err = this.track.lastError;
				this.track.lastError = null;
				if (err instanceof LinkLostError || /reach|connect|closed|link/i.test(err.message)) {
					await this.media.transport.waitForLink();
				}
				continue;
			}
			await this.track.wait();
		}
	}

	/** Keeps the blocks from the read position up to the allowance on their way. */
	private request() {
		if (this.closed) return;
		const first = this.track.blockOf(this.position);
		const allowed = Math.min(this.end, this.media.allowedEnd(this.track, this.start));
		if (allowed < this.position) return;
		const last = this.track.blockOf(allowed);
		this.track.fetch(first, last, (index) => (index === first ? PRIORITY_PLAYBACK : PRIORITY_READAHEAD), this.owner, MAX_READER_REQUESTS);
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		this.track.cancelOwned(this.owner);
		this.track.readers--;
		this.track.notify();
		this.media.readerClosed(this);
	}
}

interface Playhead {
	position: number;
	duration: number;
}

/** All remote tracks this device knows about, plus the data-use policy. */
export class RemoteMediaStore {
	private readonly tracks = new Map<number, RemoteTrack>();
	private readonly infoRequests = new Map<number, Promise<RemoteTrack>>();
	private readonly playheads = new Map<number, Playhead>();
	private playheadWaiters: Array<() => void> = [];
	private keep = new Set<number>();
	private lastReader: RemoteReader | null = null;
	private downloading: { slotId: number } | null = null;
	private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
	policy: DataPolicy = NORMAL_POLICY;
	readonly transport: RangeTransport;
	private readonly onTransfer: (snapshot: MediaTransferSnapshot | null) => void;

	constructor(transport: RangeTransport, onTransfer: (snapshot: MediaTransferSnapshot | null) => void) {
		this.transport = transport;
		this.onTransfer = onTransfer;
	}

	/** Track metadata from the desktop (cached); rejects if the slot is gone there. */
	getTrack(slotId: number): Promise<RemoteTrack> {
		const existing = this.tracks.get(slotId);
		if (existing) return Promise.resolve(existing);
		let pending = this.infoRequests.get(slotId);
		if (!pending) {
			pending = this.transport
				.trackInfo(slotId)
				.then((info) => {
					const known = this.tracks.get(slotId);
					if (known) return known;
					const track = new RemoteTrack(info, this.transport, () => this.onBytes());
					this.tracks.set(slotId, track);
					return track;
				})
				.finally(() => this.infoRequests.delete(slotId));
			this.infoRequests.set(slotId, pending);
		}
		return pending;
	}

	openReader(track: RemoteTrack, start: number, end: number): RemoteReader {
		const reader = new RemoteReader(this, track, start, end);
		this.lastReader = reader;
		track.retired = false;
		this.emitSnapshot();
		return reader;
	}

	readerClosed(reader: RemoteReader) {
		const track = reader.track;
		if (this.lastReader === reader) this.lastReader = null;
		if (track.readers <= 0 && track.retired) this.drop(track);
	}

	/** Last byte a reader starting at `start` may fetch now: read-ahead is measured from the playhead. */
	allowedEnd(track: RemoteTrack, start: number): number {
		const p = this.policy;
		const head = this.playheads.get(track.slotId);
		let ahead = p.readAheadMinBytes;
		let from = start;
		if (head && head.duration > 0) {
			const bytesPerSec = track.info.size / head.duration;
			ahead = Math.min(p.readAheadMaxBytes, Math.max(p.readAheadMinBytes, bytesPerSec * p.readAheadSec));
			from = Math.max(start, Math.floor(head.position * bytesPerSec));
		}
		return Math.min(track.info.size - 1, from + Math.ceil(ahead));
	}

	/** Resolves when the playhead moves (or after a while, to re-check). */
	waitForPlayhead(): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(done, 2000);
			this.playheadWaiters.push(done);
		});
	}

	/** The player's position in a slot; lets throttled readers move on. */
	setPlayhead(slotId: number, position: number, duration: number) {
		const prev = this.playheads.get(slotId);
		this.playheads.set(slotId, { position, duration });
		if (this.playheads.size > 6) {
			const oldest = this.playheads.keys().next().value;
			if (oldest !== undefined && oldest !== slotId) this.playheads.delete(oldest);
		}
		if (!prev || Math.abs(prev.position - position) > 0.5 || prev.duration !== duration) {
			const waiters = this.playheadWaiters;
			this.playheadWaiters = [];
			for (const resolve of waiters) resolve();
		}
	}

	setPolicy(policy: DataPolicy) {
		if (this.policy === policy) return;
		this.policy = policy;
		const waiters = this.playheadWaiters;
		this.playheadWaiters = [];
		for (const resolve of waiters) resolve();
		this.enforceBudget();
	}

	/** Fetches the start of an upcoming track so it begins without a gap. */
	async preloadHead(slotId: number, bytes = this.policy.preloadBytes): Promise<void> {
		const track = await this.getTrack(slotId);
		if (!this.keep.has(slotId) && this.keep.size > 0) return;
		const last = track.blockOf(Math.max(0, Math.min(track.info.size, bytes) - 1));
		track.fetch(0, last, () => PRIORITY_PRELOAD, track.preloadOwner, 2);
	}

	/** Whether the first `bytes` of a slot are already here. */
	hasHead(slotId: number, bytes = this.policy.preloadBytes): boolean {
		const track = this.tracks.get(slotId);
		if (!track) return false;
		return track.hasRange(0, track.blockOf(Math.max(0, Math.min(track.info.size, bytes) - 1)));
	}

	/**
	 * Fallback without a service worker: fetches a whole track and returns it as
	 * a Blob (playback can only start once it is complete).
	 */
	async download(slotId: number, prio = PRIORITY_PLAYBACK, signal?: { cancelled: boolean }): Promise<Blob> {
		const track = await this.getTrack(slotId);
		const owner = {};
		const parts: Uint8Array[] = [];
		let position = 0;
		if (prio === PRIORITY_PLAYBACK) this.downloading = { slotId };
		this.emitSnapshot();
		let retries = 0;
		try {
			while (position < track.info.size) {
				if (signal?.cancelled || this.tracks.get(slotId) !== track) throw new Error("Transfer cancelled");
				const chunk = track.available(position);
				if (chunk) {
					parts.push(chunk.slice());
					position += chunk.byteLength;
					track.trimBefore(track.blockOf(position));
					continue;
				}
				const first = track.blockOf(position);
				track.fetch(first, track.blockCount - 1, () => prio, owner, MAX_READER_REQUESTS);
				if (!track.isPending(first) && track.lastError) {
					if (++retries > READ_RETRIES) throw track.lastError;
					track.lastError = null;
					await this.transport.waitForLink();
					continue;
				}
				await track.wait();
			}
		} finally {
			track.cancelOwned(owner);
			if (this.downloading?.slotId === slotId) this.downloading = null;
			this.emitSnapshot();
		}
		return new Blob(parts as BlobPart[], { type: track.info.mime });
	}

	/** Keeps only these slots; others are dropped (after their open readers finish). */
	retain(slotIds: number[]) {
		this.keep = new Set(slotIds);
		for (const track of [...this.tracks.values()]) {
			if (this.keep.has(track.slotId)) continue;
			track.cancelOwned(track.preloadOwner);
			if (track.readers === 0) {
				this.drop(track);
			} else if (!track.retired) {
				track.retired = true;
				setTimeout(() => {
					if (track.retired) this.drop(track);
				}, RETIRED_READER_GRACE_MS);
			}
		}
	}

	private drop(track: RemoteTrack) {
		if (this.tracks.get(track.slotId) !== track) return;
		track.dispose();
		this.tracks.delete(track.slotId);
		this.playheads.delete(track.slotId);
		this.emitSnapshot();
	}

	dispose() {
		for (const track of this.tracks.values()) track.dispose();
		this.tracks.clear();
		this.playheads.clear();
		this.onTransfer(null);
	}

	private onBytes() {
		this.enforceBudget();
		this.emitSnapshot();
	}

	/** Frees cached audio, least useful first, when the cache outgrows the budget. */
	private enforceBudget() {
		let total = 0;
		for (const track of this.tracks.values()) total += track.bytesHeld();
		let excess = total - this.policy.cacheBudgetBytes;
		if (excess <= 0) return;
		const reading = this.lastReader;
		const ranked = [...this.tracks.values()].sort((a, b) => {
			const score = (t: RemoteTrack) => (t.readers > 0 ? 2 : this.keep.has(t.slotId) ? 1 : 0);
			return score(a) - score(b);
		});
		for (const track of ranked) {
			if (excess <= 0) return;
			if (track.readers === 0 && !this.keep.has(track.slotId)) {
				excess -= track.bytesHeld();
				this.drop(track);
				continue;
			}
			// Never evict what a reader is about to play.
			const keepFrom = reading?.track === track ? track.blockOf(reading.offset) : Infinity;
			const keepTo = reading?.track === track ? track.blockOf(this.allowedEnd(track, reading.start)) : -1;
			excess -= track.evict(excess, keepFrom, keepTo);
		}
	}

	private emitSnapshot() {
		if (this.snapshotTimer) return;
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = null;
			this.onTransfer(this.snapshot());
		}, 250);
	}

	snapshot(): MediaTransferSnapshot | null {
		const slotId = this.downloading?.slotId ?? this.lastReader?.track.slotId ?? null;
		const track = slotId !== null ? this.tracks.get(slotId) : undefined;
		if (!track) return null;
		return {
			slotId: track.slotId,
			name: track.info.name,
			bytes: track.received,
			size: track.info.size,
			mode: this.downloading?.slotId === track.slotId ? "download" : "stream",
		};
	}
}

/** Mobile data heuristics: the OS "data saver" switch, or a cellular / slow link. */
export function detectMeteredConnection(): boolean {
	const connection = (navigator as Navigator & {
		connection?: { saveData?: boolean; type?: string; effectiveType?: string };
	}).connection;
	if (!connection) return false;
	if (connection.saveData) return true;
	if (connection.type === "cellular") return true;
	return connection.effectiveType === "2g" || connection.effectiveType === "slow-2g" || connection.effectiveType === "3g";
}

export function onConnectionChange(listener: () => void): () => void {
	const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
	if (!connection || typeof connection.addEventListener !== "function") return () => {};
	connection.addEventListener("change", listener);
	return () => connection.removeEventListener("change", listener);
}

export { LinkLostError };
