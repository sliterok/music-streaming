import type { Readable } from "node:stream";
import {
	PeerConnection,
	type DataChannel,
	type IceServer,
} from "node-datachannel";
import {
	PRIORITY_PRELOAD,
	RTC_BUFFER_HIGH_WATER,
	RTC_BUFFER_LOW_WATER,
	RTC_CHUNK_BYTES,
	RTC_CONTROL_LABEL,
	RTC_DATA_LABEL,
	RTC_PROTOCOL_VERSION,
	encodeFrame,
	normalizeCandidateLine,
	parseSlaveMessage,
	type MasterToSlaveMessage,
	type RpcMethod,
	type SlaveToMasterMessage,
	type TransferKind,
} from "../shared/rtc-protocol.ts";
import type {
	ConnectedSlaveInfo,
	IceServerEntry,
	IceServersPayload,
	MasterRelayStatus,
	SignalMessage,
	SignalingState,
	SignalSlaveSummary,
	TransportPath,
} from "../shared/types.ts";
import { audioMimeType, type LocalP2PEngine } from "./local-engine.ts";

const STATUS_PUSH_MS = 1500;
const STATS_INTERVAL_MS = 1000;
const ICE_CACHE_MS = 9 * 60 * 1000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30_000;
const LOW_WATER_POLL_MS = 250;
/**
 * A transfer that has waited this long for its next chunk is waiting on the
 * swarm: lower-priority transfers may use the link meanwhile.
 */
const STARVED_AFTER_MS = 40;
/** Transfers streaming at once per device; more wait in a priority queue. */
const MAX_ACTIVE_TRANSFERS = 4;
const MAX_QUEUED_TRANSFERS = 64;
/** How long a track's streaming counter stays in the Engine tab after its last byte. */
const TRANSFER_DISPLAY_MS = 4000;
/** Close code the VDS uses when a newer desktop takes over the master role. */
const CLOSE_REPLACED = 4000;
/** Close code the VDS uses when a paired engine token is revoked by the user. */
const CLOSE_REVOKED = 4002;
const ENGINE_TOKEN_PREFIX = "tre_";
const FALLBACK_STUN = "stun:stun.cloudflare.com:3478";

interface TransferJob {
	rid: number;
	kind: TransferKind;
	slotId: number;
	/** Inclusive byte range (ranges only). */
	start: number;
	end: number;
	torrentId: number | null;
	folder: string;
	prio: number;
	cancelled: boolean;
	/** Holding a chunk it is pushing onto the channel; lower priorities wait meanwhile. */
	sending: boolean;
	/** When it started waiting for its next chunk (null: not waiting). */
	awaitingSince: number | null;
	stream: Readable | null;
	bytes: number;
	size: number;
}

/** Per-track counters for the Engine tab ("Streaming foo.flac · 12 MB / 40 MB"). */
interface StreamedTrack {
	name: string;
	size: number;
	bytes: number;
	at: number;
}

interface SlavePeer {
	peerId: string;
	deviceName: string;
	userAgent: string;
	connectedAt: number;
	pc: PeerConnection;
	control: DataChannel | null;
	data: DataChannel | null;
	state: string;
	path: TransportPath;
	lastBytesSent: number;
	rate: number;
	rttMs: number | null;
	/** Waiting to start, highest priority first. */
	queue: TransferJob[];
	/** Streaming now, by request id. */
	active: Map<number, TransferJob>;
	streamed: Map<number, StreamedTrack>;
	lowWaiters: Array<() => void>;
	statusTimer: ReturnType<typeof setInterval> | null;
	closed: boolean;
}

export interface RankedTransfer {
	prio: number;
	cancelled: boolean;
	sending: boolean;
	awaitingSince: number | null;
}

/**
 * Strict priority between a device's transfers: `job` waits while a more
 * urgent one is sending or about to (it has just asked for its next chunk). A
 * transfer stuck waiting on the swarm stops blocking the others.
 */
export function isOutranked(job: RankedTransfer, others: Iterable<RankedTransfer>, now: number): boolean {
	for (const other of others) {
		if (other === job || other.cancelled || other.prio >= job.prio) continue;
		if (other.sending) return true;
		if (other.awaitingSince !== null && now - other.awaitingSince < STARVED_AFTER_MS) return true;
	}
	return false;
}

/** Reads the user id from a VDS session token without verifying it (the VDS does). */
export function peekSessionUserId(token: string | null): number | null {
	if (!token) return null;
	const [payload] = token.split(".");
	if (!payload) return null;
	try {
		const json = Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
		const uid = Number((JSON.parse(json) as { uid?: unknown }).uid);
		return Number.isInteger(uid) && uid > 0 ? uid : null;
	} catch {
		return null;
	}
}

/** Converts W3C-style ICE servers into libdatachannel's structured form. */
export function toNativeIceServers(entries: IceServerEntry[]): Array<string | IceServer> {
	const stun: string[] = [];
	const turnUdp: IceServer[] = [];
	const turnStream: IceServer[] = [];

	for (const entry of entries) {
		const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
		for (const rawUrl of urls) {
			const match = /^(stuns?|turns?):([^:?\s]+)(?::(\d+))?(?:\?transport=(udp|tcp))?$/i.exec(String(rawUrl).trim());
			if (!match) continue;
			const scheme = (match[1] ?? "").toLowerCase();
			const hostname = match[2] ?? "";
			const secure = scheme.endsWith("s");
			const port = match[3] ? Number(match[3]) : secure ? 5349 : 3478;
			const transport = (match[4] ?? "udp").toLowerCase();

			if (scheme.startsWith("stun")) {
				stun.push(`stun:${hostname}:${port}`);
				continue;
			}
			if (!entry.username || !entry.credential) continue;
			const server: IceServer = {
				hostname,
				port,
				username: entry.username,
				password: entry.credential,
				relayType: secure ? "TurnTls" : transport === "tcp" ? "TurnTcp" : "TurnUdp",
			};
			if (server.relayType === "TurnUdp") turnUdp.push(server);
			else turnStream.push(server);
		}
	}

	// libjuice only uses one STUN server and a couple of relays; prefer UDP plus one firewall-friendly fallback.
	const preferredStream =
		turnStream.find((s) => s.relayType === "TurnTls" && s.port === 443) ?? turnStream[0];
	const result: Array<string | IceServer> = [stun[0] ?? FALLBACK_STUN];
	if (turnUdp[0]) result.push(turnUdp[0]);
	if (preferredStream) result.push(preferredStream);
	return result;
}

function describeHost(): string {
	const platform =
		process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";
	return `${platform} Desktop`;
}

export interface MasterRelayOptions {
	engine: LocalP2PEngine;
	vdsUrl: string;
	deviceName?: string;
	onStateChange?: (state: SignalingState, error: string | null) => void;
}

/**
 * Desktop side of Master → Slave streaming: keeps a signaling WebSocket open on
 * the VDS for the signed-in account and serves every slave over WebRTC.
 */
export class MasterRelay {
	private readonly engine: LocalP2PEngine;
	private readonly vdsUrl: string;
	private readonly deviceName: string;
	private readonly onStateChange?: (state: SignalingState, error: string | null) => void;
	readonly available: boolean;

	private sessionToken: string | null = null;
	private sessionIdentity: string | null = null;
	private sessionUserId: number | null = null;
	private ws: WebSocket | null = null;
	private state: SignalingState;
	private error: string | null = null;
	private reconnectDelay = RECONNECT_BASE_MS;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private iceCache: { servers: Array<string | IceServer>; turnConfigured: boolean; expiresAt: number } | null = null;
	private readonly peers = new Map<string, SlavePeer>();
	private readonly knownSlaves = new Map<string, SignalSlaveSummary>();
	private readonly pendingCandidates = new Map<string, Array<{ candidate: string; mid: string }>>();
	private readonly statsTimer: ReturnType<typeof setInterval>;
	private destroyed = false;

	constructor(options: MasterRelayOptions) {
		this.engine = options.engine;
		this.vdsUrl = options.vdsUrl.replace(/\/+$/, "");
		this.deviceName = options.deviceName ?? describeHost();
		this.onStateChange = options.onStateChange;
		this.available = MasterRelay.probeNativeWebRtc();
		this.state = this.available ? "signed-out" : "unavailable";
		if (!this.available) {
			this.error = "WebRTC native addon is not available on this platform build";
		}
		this.statsTimer = setInterval(() => this.sampleStats(), STATS_INTERVAL_MS);
		this.statsTimer.unref?.();
	}

	private static probeNativeWebRtc(): boolean {
		try {
			const probe = new PeerConnection("probe", { iceServers: [] });
			probe.close();
			return true;
		} catch (err) {
			console.warn("[Master Relay] WebRTC unavailable:", (err as Error).message);
			return false;
		}
	}

	// ==================== Session & signaling ====================

	private setState(state: SignalingState, error: string | null = this.error) {
		const changed = this.state !== state || this.error !== error;
		this.state = state;
		this.error = error;
		if (changed) this.onStateChange?.(state, error);
	}

	setSession(token: string | null) {
		if (!this.available || this.destroyed) return;
		const cleanToken = typeof token === "string" && token.trim() ? token.trim() : null;
		const isPairedToken = Boolean(cleanToken && cleanToken.startsWith(ENGINE_TOKEN_PREFIX) && cleanToken.length >= 24);
		const userId = isPairedToken ? null : peekSessionUserId(cleanToken);
		const identity = isPairedToken ? `engine:${cleanToken}` : userId ? `user:${userId}` : null;

		if (!cleanToken || !identity) {
			this.sessionToken = null;
			this.sessionIdentity = null;
			this.sessionUserId = null;
			this.disconnectSignaling();
			this.closeAllPeers();
			this.setState("signed-out", null);
			return;
		}

		const sameIdentity = identity === this.sessionIdentity;
		this.sessionToken = cleanToken;
		if (sameIdentity && (this.state === "online" || this.state === "connecting")) return;

		if (!sameIdentity) {
			this.closeAllPeers();
			this.iceCache = null;
		}
		this.sessionIdentity = identity;
		this.sessionUserId = userId;
		this.disconnectSignaling();
		this.reconnectDelay = RECONNECT_BASE_MS;
		void this.connectSignaling();
	}

	private disconnectSignaling() {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		const ws = this.ws;
		this.ws = null;
		if (ws) {
			ws.onopen = null;
			ws.onmessage = null;
			ws.onclose = null;
			ws.onerror = null;
			try {
				ws.close(1000, "Session changed");
			} catch {}
		}
	}

	private scheduleReconnect() {
		if (this.destroyed || !this.sessionToken || this.reconnectTimer) return;
		const delay = this.reconnectDelay;
		this.reconnectDelay = Math.min(RECONNECT_MAX_MS, this.reconnectDelay * 2);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			void this.connectSignaling();
		}, delay);
		this.reconnectTimer.unref?.();
	}

	private async connectSignaling() {
		const token = this.sessionToken;
		if (!token || this.destroyed) return;
		this.setState("connecting", null);

		// Validates the token and warms the TURN credentials before the room opens.
		const ice = await this.loadIceServers(true);
		if (token !== this.sessionToken || this.destroyed) return;
		if (ice === "unauthorized") {
			const isPaired = token.startsWith(ENGINE_TOKEN_PREFIX);
			this.sessionToken = null;
			this.sessionIdentity = null;
			this.setState(
				"signed-out",
				isPaired
					? "Paired engine token expired or was revoked — run with --pair to link again"
					: "Desktop session expired — sign in again to stream to your phone",
			);
			return;
		}

		const base = this.vdsUrl.replace(/^http/i, "ws");
		const url = `${base}/api/signal?role=master&device=${encodeURIComponent(this.deviceName)}`;
		let ws: WebSocket;
		try {
			ws =
				typeof Bun !== "undefined"
					? new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as unknown as string[])
					: new WebSocket(`${url}&auth_token=${encodeURIComponent(token)}`);
		} catch (err) {
			this.setState("offline", (err as Error).message);
			this.scheduleReconnect();
			return;
		}
		this.ws = ws;

		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.reconnectDelay = RECONNECT_BASE_MS;
			this.setState("online", null);
		};
		ws.onmessage = (event: MessageEvent) => {
			if (this.ws !== ws) return;
			this.handleSignal(String(event.data));
		};
		ws.onerror = () => {};
		ws.onclose = (event: CloseEvent) => {
			if (this.ws !== ws) return;
			this.ws = null;
			if (event.code === CLOSE_REPLACED) {
				this.setState("offline", "Another Torrent Radio engine took over streaming for this account");
				return;
			}
			if (event.code === CLOSE_REVOKED) {
				this.sessionToken = null;
				this.sessionIdentity = null;
				this.closeAllPeers();
				this.setState("signed-out", "Paired engine token was revoked — run with --pair to link again");
				return;
			}
			this.setState("offline", event.reason || "Signaling connection lost — retrying");
			this.scheduleReconnect();
		};
	}

	/** Reconnects after another desktop replaced this one. */
	reclaim() {
		if (!this.sessionToken) return;
		this.disconnectSignaling();
		this.reconnectDelay = RECONNECT_BASE_MS;
		void this.connectSignaling();
	}

	private async loadIceServers(force = false): Promise<Array<string | IceServer> | "unauthorized"> {
		if (!force && this.iceCache && Date.now() < this.iceCache.expiresAt) return this.iceCache.servers;
		const token = this.sessionToken;
		if (!token) return [FALLBACK_STUN];
		try {
			const res = await fetch(`${this.vdsUrl}/api/rtc/ice-servers`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			if (res.status === 401) return "unauthorized";
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const payload = (await res.json()) as IceServersPayload;
			const servers = toNativeIceServers(Array.isArray(payload.iceServers) ? payload.iceServers : []);
			this.iceCache = { servers, turnConfigured: Boolean(payload.turnConfigured), expiresAt: Date.now() + ICE_CACHE_MS };
			return servers;
		} catch (err) {
			console.warn("[Master Relay] ICE server fetch failed:", (err as Error).message);
			return this.iceCache?.servers ?? [FALLBACK_STUN];
		}
	}

	private sendSignal(message: SignalMessage) {
		const ws = this.ws;
		if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
	}

	private handleSignal(raw: string) {
		let message: SignalMessage;
		try {
			message = JSON.parse(raw) as SignalMessage;
		} catch {
			return;
		}
		switch (message.type) {
			case "room-state":
				for (const slave of message.slaves ?? []) this.knownSlaves.set(slave.peerId, slave);
				break;
			case "slave-joined":
				this.knownSlaves.set(message.peerId, {
					peerId: message.peerId,
					deviceName: message.deviceName,
					userAgent: message.userAgent,
					connectedAt: message.connectedAt,
				});
				break;
			case "slave-left":
				this.knownSlaves.delete(message.peerId);
				this.removePeer(message.peerId);
				break;
			case "rtc-offer":
				if (message.fromPeerId) void this.acceptOffer(message.fromPeerId, message.sdp);
				break;
			case "rtc-candidate": {
				if (!message.fromPeerId) break;
				const candidate = normalizeCandidateLine(message.candidate);
				const peer = this.peers.get(message.fromPeerId);
				if (peer && !peer.closed) {
					try {
						peer.pc.addRemoteCandidate(candidate, message.sdpMid);
					} catch {}
				} else {
					const queue = this.pendingCandidates.get(message.fromPeerId) ?? [];
					queue.push({ candidate, mid: message.sdpMid });
					this.pendingCandidates.set(message.fromPeerId, queue);
				}
				break;
			}
			default:
				break;
		}
	}

	// ==================== Peer connections ====================

	private async acceptOffer(peerId: string, sdp: string) {
		this.removePeer(peerId, { keepCandidates: true });
		const ice = await this.loadIceServers();
		const iceServers = ice === "unauthorized" ? [FALLBACK_STUN] : ice;
		if (this.destroyed) return;

		const known = this.knownSlaves.get(peerId);
		let pc: PeerConnection;
		try {
			pc = new PeerConnection(`master-${peerId}`, { iceServers, enableIceTcp: false });
		} catch (err) {
			console.warn("[Master Relay] Could not create peer connection:", (err as Error).message);
			return;
		}

		const peer: SlavePeer = {
			peerId,
			deviceName: known?.deviceName ?? "Remote device",
			userAgent: known?.userAgent ?? "",
			connectedAt: Date.now(),
			pc,
			control: null,
			data: null,
			state: "connecting",
			path: "connecting",
			lastBytesSent: 0,
			rate: 0,
			rttMs: null,
			queue: [],
			active: new Map(),
			streamed: new Map(),
			lowWaiters: [],
			statusTimer: null,
			closed: false,
		};
		this.peers.set(peerId, peer);

		pc.onLocalDescription((localSdp, type) => {
			if (type === "answer") this.sendSignal({ type: "rtc-answer", targetPeerId: peerId, sdp: localSdp });
		});
		pc.onLocalCandidate((candidate, mid) => {
			this.sendSignal({
				type: "rtc-candidate",
				targetPeerId: peerId,
				candidate: normalizeCandidateLine(candidate),
				sdpMid: mid,
			});
		});
		pc.onStateChange((state) => {
			peer.state = state;
			if (state === "connected") this.updatePath(peer);
			if (state === "failed" || state === "closed") this.removePeer(peerId);
		});
		pc.onDataChannel((channel) => this.attachChannel(peer, channel));

		try {
			pc.setRemoteDescription(sdp, "offer");
		} catch (err) {
			console.warn("[Master Relay] Invalid offer from slave:", (err as Error).message);
			this.removePeer(peerId);
			return;
		}

		for (const { candidate, mid } of this.pendingCandidates.get(peerId) ?? []) {
			try {
				pc.addRemoteCandidate(candidate, mid);
			} catch {}
		}
		this.pendingCandidates.delete(peerId);
	}

	private attachChannel(peer: SlavePeer, channel: DataChannel) {
		const label = channel.getLabel();
		if (label === RTC_DATA_LABEL) {
			peer.data = channel;
			channel.setBufferedAmountLowThreshold(RTC_BUFFER_LOW_WATER);
			channel.onBufferedAmountLow(() => this.releaseWaiters(peer));
			channel.onClosed(() => this.removePeer(peer.peerId));
			this.pump(peer);
			return;
		}
		if (label !== RTC_CONTROL_LABEL) {
			channel.close();
			return;
		}

		peer.control = channel;
		channel.onMessage((msg) => {
			if (typeof msg !== "string") return;
			const parsed = parseSlaveMessage(msg);
			if (parsed) void this.handleSlaveMessage(peer, parsed);
		});
		channel.onClosed(() => this.removePeer(peer.peerId));
		const greet = () => {
			this.sendControl(peer, { t: "welcome", version: RTC_PROTOCOL_VERSION, masterName: this.deviceName });
			this.pushStatus(peer);
		};
		if (channel.isOpen()) greet();
		else channel.onOpen(greet);
		peer.statusTimer = setInterval(() => this.pushStatus(peer), STATUS_PUSH_MS);
		peer.statusTimer.unref?.();
	}

	private sendControl(peer: SlavePeer, message: MasterToSlaveMessage) {
		const channel = peer.control;
		if (!channel || peer.closed || !channel.isOpen()) return;
		try {
			channel.sendMessage(JSON.stringify(message));
		} catch {}
	}

	private sendData(peer: SlavePeer, message: MasterToSlaveMessage) {
		const channel = peer.data;
		if (!channel || peer.closed || !channel.isOpen()) return;
		try {
			channel.sendMessage(JSON.stringify(message));
		} catch {}
	}

	private pushStatus(peer: SlavePeer) {
		this.sendControl(peer, { t: "status", s: this.engine.getStatus() });
	}

	private async handleSlaveMessage(peer: SlavePeer, message: SlaveToMasterMessage) {
		switch (message.t) {
			case "hello":
				if (message.deviceName) peer.deviceName = message.deviceName;
				break;
			case "rpc":
				try {
					const result = await this.dispatchRpc(peer, message.m, message.p);
					this.sendControl(peer, { t: "rpc-res", id: message.id, ok: true, r: result });
				} catch (err) {
					this.sendControl(peer, { t: "rpc-res", id: message.id, ok: false, e: (err as Error).message });
				}
				break;
			case "get-range":
				this.enqueue(peer, this.newJob(message.rid, "range", message.slotId, message.prio, message.start, message.end));
				break;
			case "get-cover": {
				// Covers can be a few MB: they never hold up audio that is playing.
				const job = this.newJob(message.rid, "cover", message.slotId, PRIORITY_PRELOAD, 0, 0);
				job.torrentId = message.torrentId;
				job.folder = message.folder;
				this.enqueue(peer, job);
				break;
			}
			case "cancel":
				this.cancelJob(peer, message.rid);
				break;
		}
	}

	private newJob(rid: number, kind: TransferKind, slotId: number, prio: number, start: number, end: number): TransferJob {
		return {
			rid,
			kind,
			slotId,
			start,
			end,
			torrentId: null,
			folder: "",
			prio,
			cancelled: false,
			sending: false,
			awaitingSince: null,
			stream: null,
			bytes: 0,
			size: 0,
		};
	}

	private async dispatchRpc(peer: SlavePeer, method: RpcMethod, rawParams: unknown): Promise<unknown> {
		const params = (typeof rawParams === "object" && rawParams !== null ? rawParams : {}) as Record<string, unknown>;
		switch (method) {
			case "status":
				return this.engine.getStatus();
			case "files":
				return this.engine.getCurrentFiles();
			case "candidates":
				return this.engine.enqueueCandidates(params.releases, {
					replace: Boolean(params.replace),
					shuffleMode: params.shuffleMode,
					loopMode: params.loopMode,
				});
			case "modes":
				return this.engine.setPlaybackModes(params);
			case "skip":
				return await this.engine.skip();
			case "skipRelease":
				return await this.engine.skipRelease();
			case "progress":
				return this.engine.reportPlayback({ ...params, deviceName: params.deviceName ?? peer.deviceName });
			case "trackInfo":
				return this.engine.getTrackInfo(params.slotId);
			case "play":
				return await this.engine.playReleaseTrack({ release: params.release, filename: params.filename });
			case "inspect":
				return await this.engine.inspectRelease({ release: params.release });
			case "ack":
				this.engine.ackEvents(params);
				return { ok: true };
			case "claim":
				return this.engine.claimPlayback({
					deviceId: params.deviceId,
					deviceName: params.deviceName ?? peer.deviceName,
				});
		}
	}

	// ==================== Transfers ====================

	private enqueue(peer: SlavePeer, job: TransferJob) {
		if (peer.closed || peer.active.has(job.rid) || peer.queue.some((q) => q.rid === job.rid)) return;
		if (peer.queue.length >= MAX_QUEUED_TRANSFERS) {
			this.sendData(peer, { t: "tx-error", rid: job.rid, e: "Too many pending transfers" });
			return;
		}
		// Stable insert: after every queued job of the same or a more urgent priority.
		const at = peer.queue.findIndex((q) => q.prio > job.prio);
		if (at < 0) peer.queue.push(job);
		else peer.queue.splice(at, 0, job);
		this.pump(peer);
	}

	private cancelJob(peer: SlavePeer, rid: number) {
		const queued = peer.queue.findIndex((q) => q.rid === rid);
		if (queued >= 0) peer.queue.splice(queued, 1);
		const job = peer.active.get(rid);
		if (!job) return;
		job.cancelled = true;
		// Unblocks a read that waits for pieces the swarm has not delivered yet.
		job.stream?.destroy();
		this.releaseWaiters(peer);
	}

	private pump(peer: SlavePeer) {
		while (!peer.closed && peer.active.size < MAX_ACTIVE_TRANSFERS && peer.data?.isOpen()) {
			const job = peer.queue.shift();
			if (!job) return;
			peer.active.set(job.rid, job);
			this.runTransfer(peer, job)
				.catch((err: Error) => {
					if (!job.cancelled) this.sendData(peer, { t: "tx-error", rid: job.rid, e: err.message });
				})
				.finally(() => {
					job.stream?.destroy();
					job.stream = null;
					peer.active.delete(job.rid);
					this.releaseWaiters(peer);
					this.pump(peer);
				});
		}
	}

	private async runTransfer(peer: SlavePeer, job: TransferJob) {
		if (job.kind === "cover") {
			const cover = await this.engine.getCoverArt(job.torrentId, job.slotId, job.folder);
			if (job.cancelled) return;
			if (!cover) throw new Error("No cover art available");
			job.size = cover.buffer.length;
			this.sendData(peer, { t: "tx-begin", rid: job.rid, size: job.size, mime: cover.mime });
			await this.sendBytes(peer, job, cover.buffer, null);
			if (!job.cancelled && !peer.closed) this.sendData(peer, { t: "tx-end", rid: job.rid, bytes: job.bytes });
			return;
		}

		const slot = this.engine.getSlotForStream(job.slotId, { strict: true });
		if (!slot || slot.torrent.destroyed) throw new Error("Track is no longer available on the desktop");
		const file = slot.file;
		if (job.start >= file.length) throw new Error("Requested range starts past the end of the track");
		const end = Math.min(job.end, file.length - 1);
		job.size = end - job.start + 1;
		this.sendData(peer, { t: "tx-begin", rid: job.rid, size: job.size, mime: audioMimeType(file.name) });

		let track = peer.streamed.get(job.slotId);
		if (!track) {
			track = { name: file.name, size: file.length, bytes: 0, at: Date.now() };
			peer.streamed.set(job.slotId, track);
			// Keep only a few recent tracks for the Engine tab.
			for (const key of peer.streamed.keys()) {
				if (peer.streamed.size <= 4) break;
				peer.streamed.delete(key);
			}
		}

		// WebTorrent reads `end: 0` as "to the end of the file": ask for one extra byte (sendBytes stops at job.size).
		const streamEnd = end === 0 && file.length > 1 ? 1 : end;
		const stream = file.createReadStream({ start: job.start, end: streamEnd });
		job.stream = stream;
		const chunks = stream[Symbol.asyncIterator]();
		try {
			for (;;) {
				job.awaitingSince = performance.now();
				const next = await chunks.next();
				job.awaitingSince = null;
				if (next.done || job.cancelled || peer.closed) break;
				await this.sendBytes(peer, job, next.value as Uint8Array, track);
				if (job.bytes >= job.size) break;
			}
		} catch (err) {
			if (!job.cancelled) throw err;
		} finally {
			job.awaitingSince = null;
			stream.destroy();
		}
		if (!job.cancelled && !peer.closed) this.sendData(peer, { t: "tx-end", rid: job.rid, bytes: job.bytes });
	}

	/**
	 * Frames a chunk onto the data channel. Waits while the channel is backed up,
	 * and while a more urgent transfer has bytes ready (strict priority: audio
	 * that is playing goes before a preload, which goes before covers).
	 */
	private async sendBytes(peer: SlavePeer, job: TransferJob, data: Uint8Array, track: StreamedTrack | null) {
		job.sending = true;
		try {
			for (let offset = 0; offset < data.byteLength; offset += RTC_CHUNK_BYTES) {
				for (;;) {
					if (job.cancelled || peer.closed) return;
					const channel = peer.data;
					if (!channel || !channel.isOpen()) throw new Error("Data channel closed");
					const outranked = this.isOutranked(peer, job);
					if (!outranked && channel.bufferedAmount() <= RTC_BUFFER_HIGH_WATER) break;
					// Re-check soon when only outranked: the other transfer may start waiting on the swarm.
					await this.waitForLowWater(peer, outranked ? STARVED_AFTER_MS : LOW_WATER_POLL_MS);
				}
				const remaining = job.size - job.bytes;
				if (remaining <= 0) return;
				const piece = data.subarray(offset, Math.min(offset + RTC_CHUNK_BYTES, data.byteLength, offset + remaining));
				peer.data?.sendMessageBinary(encodeFrame(job.rid, piece));
				job.bytes += piece.byteLength;
				if (track) {
					track.bytes += piece.byteLength;
					track.at = Date.now();
				}
			}
		} finally {
			job.sending = false;
			// It asks for its next chunk right away: it keeps precedence unless the swarm makes it wait.
			job.awaitingSince = performance.now();
			this.releaseWaiters(peer);
		}
	}

	private isOutranked(peer: SlavePeer, job: TransferJob): boolean {
		return isOutranked(job, peer.active.values(), performance.now());
	}

	private waitForLowWater(peer: SlavePeer, timeoutMs = LOW_WATER_POLL_MS): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(done, timeoutMs);
			function done() {
				clearTimeout(timer);
				resolve();
			}
			peer.lowWaiters.push(done);
		});
	}

	private releaseWaiters(peer: SlavePeer) {
		const waiters = peer.lowWaiters.splice(0);
		for (const waiter of waiters) waiter();
	}

	// ==================== Stats & lifecycle ====================

	private updatePath(peer: SlavePeer) {
		try {
			const pair = peer.pc.getSelectedCandidatePair();
			if (!pair) return;
			peer.path = pair.local.type === "relay" || pair.remote.type === "relay" ? "turn" : "direct";
		} catch {}
	}

	private sampleStats() {
		for (const peer of this.peers.values()) {
			if (peer.closed) continue;
			try {
				const sent = peer.pc.bytesSent();
				peer.rate = Math.max(0, ((sent - peer.lastBytesSent) * 1000) / STATS_INTERVAL_MS);
				peer.lastBytesSent = sent;
				const rtt = peer.pc.rtt();
				peer.rttMs = Number.isFinite(rtt) && rtt >= 0 ? rtt : null;
				if (peer.state === "connected") this.updatePath(peer);
			} catch {}
		}
	}

	kick(peerId: string): boolean {
		const exists = this.peers.has(peerId) || this.knownSlaves.has(peerId);
		this.sendSignal({ type: "kick-slave", targetPeerId: peerId });
		this.knownSlaves.delete(peerId);
		this.removePeer(peerId);
		return exists;
	}

	private removePeer(peerId: string, options: { keepCandidates?: boolean } = {}) {
		if (!options.keepCandidates) this.pendingCandidates.delete(peerId);
		const peer = this.peers.get(peerId);
		if (!peer) return;
		this.peers.delete(peerId);
		peer.closed = true;
		if (peer.statusTimer) clearInterval(peer.statusTimer);
		for (const job of peer.active.values()) {
			job.cancelled = true;
			job.stream?.destroy();
		}
		peer.queue = [];
		this.releaseWaiters(peer);
		for (const channel of [peer.control, peer.data]) {
			try {
				channel?.close();
			} catch {}
		}
		try {
			peer.pc.close();
		} catch {}
	}

	private closeAllPeers() {
		for (const peerId of [...this.peers.keys()]) this.removePeer(peerId);
		this.knownSlaves.clear();
		this.pendingCandidates.clear();
	}

	slaveCount(): number {
		let count = 0;
		for (const peer of this.peers.values()) if (peer.state === "connected") count++;
		return count;
	}

	getStatus(): MasterRelayStatus {
		const slaves: ConnectedSlaveInfo[] = [];
		const now = Date.now();
		for (const peer of this.peers.values()) {
			let latest: StreamedTrack | null = null;
			for (const track of peer.streamed.values()) {
				if (now - track.at < TRANSFER_DISPLAY_MS && (!latest || track.at > latest.at)) latest = track;
			}
			slaves.push({
				peerId: peer.peerId,
				deviceName: peer.deviceName,
				userAgent: peer.userAgent,
				transportPath: peer.path,
				state: peer.state,
				bytesSent: peer.lastBytesSent,
				transferRateBps: Math.round(peer.rate),
				rttMs: peer.rttMs,
				connectedAt: peer.connectedAt,
				currentTransfer: latest ? { kind: "track", name: latest.name, bytes: latest.bytes, size: latest.size } : null,
			});
		}
		for (const known of this.knownSlaves.values()) {
			if (this.peers.has(known.peerId)) continue;
			slaves.push({
				peerId: known.peerId,
				deviceName: known.deviceName,
				userAgent: known.userAgent,
				transportPath: "connecting",
				state: "signaling",
				bytesSent: 0,
				transferRateBps: 0,
				rttMs: null,
				connectedAt: known.connectedAt,
				currentTransfer: null,
			});
		}
		return {
			available: this.available,
			state: this.state,
			userId: this.sessionUserId,
			error: this.error,
			turnConfigured: this.iceCache?.turnConfigured ?? false,
			slaves,
		};
	}

	async destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		clearInterval(this.statsTimer);
		this.disconnectSignaling();
		this.closeAllPeers();
		// Do not call node-datachannel's global cleanup(): in 0.32.3 ~DataChannelWrapper()
		// leaves freed pointers in DataChannelWrapper::instances, causing a UAF segfault
		// when cleanup() runs CloseAll()/CleanupAll() after any channel was GC'd.
	}
}
