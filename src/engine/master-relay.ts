import mime from "mime-types";
import {
	PeerConnection,
	cleanup as cleanupNativeWebRtc,
	initLogger,
	type DataChannel,
	type IceServer,
} from "node-datachannel";
import {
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
import type { LocalP2PEngine } from "./local-engine.ts";

const STATUS_PUSH_MS = 1500;
const STATS_INTERVAL_MS = 1000;
const ICE_CACHE_MS = 9 * 60 * 1000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30_000;
const LOW_WATER_POLL_MS = 1000;
/** Close code the VDS uses when a newer desktop takes over the master role. */
const CLOSE_REPLACED = 4000;
const FALLBACK_STUN = "stun:stun.cloudflare.com:3478";

interface TransferJob {
	kind: TransferKind;
	slotId: number;
	torrentId: number | null;
	folder: string;
	cancelled: boolean;
}

interface ActiveTransfer {
	job: TransferJob;
	tx: number;
	name: string;
	bytes: number;
	size: number;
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
	queue: TransferJob[];
	active: ActiveTransfer | null;
	lowWaiters: Array<() => void>;
	statusTimer: ReturnType<typeof setInterval> | null;
	closed: boolean;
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
}

/**
 * Desktop side of Master → Slave streaming: keeps a signaling WebSocket open on
 * the VDS for the signed-in account and serves every slave over WebRTC.
 */
export class MasterRelay {
	private readonly engine: LocalP2PEngine;
	private readonly vdsUrl: string;
	private readonly deviceName: string;
	readonly available: boolean;

	private sessionToken: string | null = null;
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
	private txCounter = 0;
	private destroyed = false;

	constructor(options: MasterRelayOptions) {
		this.engine = options.engine;
		this.vdsUrl = options.vdsUrl.replace(/\/+$/, "");
		this.deviceName = options.deviceName ?? describeHost();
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
			// The binding rejects an omitted callback under Bun ("Function expected").
			initLogger("Error", (_level, message) => console.warn("[libdatachannel]", message));
		} catch (err) {
			console.warn("[Master Relay] libdatachannel logging unavailable:", (err as Error).message);
		}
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

	setSession(token: string | null) {
		if (!this.available || this.destroyed) return;
		const cleanToken = typeof token === "string" && token.trim() ? token.trim() : null;
		const userId = peekSessionUserId(cleanToken);

		if (!cleanToken || !userId) {
			this.sessionToken = null;
			this.sessionUserId = null;
			this.disconnectSignaling();
			this.closeAllPeers();
			this.state = "signed-out";
			this.error = null;
			return;
		}

		const sameUser = userId === this.sessionUserId;
		this.sessionToken = cleanToken;
		if (sameUser && (this.state === "online" || this.state === "connecting")) return;

		if (!sameUser) {
			this.closeAllPeers();
			this.iceCache = null;
		}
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
		this.state = "connecting";

		// Validates the token and warms the TURN credentials before the room opens.
		const ice = await this.loadIceServers(true);
		if (token !== this.sessionToken || this.destroyed) return;
		if (ice === "unauthorized") {
			this.state = "signed-out";
			this.error = "Desktop session expired — sign in again to stream to your phone";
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
			this.state = "offline";
			this.error = (err as Error).message;
			this.scheduleReconnect();
			return;
		}
		this.ws = ws;

		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.state = "online";
			this.error = null;
			this.reconnectDelay = RECONNECT_BASE_MS;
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
				this.state = "offline";
				this.error = "Another Torrent Radio desktop took over streaming for this account";
				return;
			}
			this.state = "offline";
			this.error = event.reason || "Signaling connection lost — retrying";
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
			active: null,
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
			case "get-track":
				this.enqueue(peer, { kind: "track", slotId: message.slotId, torrentId: null, folder: "", cancelled: false });
				break;
			case "get-cover":
				this.enqueue(peer, {
					kind: "cover",
					slotId: message.slotId,
					torrentId: message.torrentId,
					folder: message.folder,
					cancelled: false,
				});
				break;
			case "cancel":
				for (const job of peer.queue) {
					if (job.slotId === message.slotId && job.kind === message.kind) job.cancelled = true;
				}
				peer.queue = peer.queue.filter((job) => !job.cancelled);
				if (peer.active && peer.active.job.slotId === message.slotId && peer.active.job.kind === message.kind) {
					peer.active.job.cancelled = true;
					this.releaseWaiters(peer);
				}
				break;
		}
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
		const duplicate =
			peer.queue.some((q) => q.kind === job.kind && q.slotId === job.slotId) ||
			(peer.active && !peer.active.job.cancelled && peer.active.job.kind === job.kind && peer.active.job.slotId === job.slotId);
		if (duplicate) return;
		// Covers are tiny: let them jump ahead of queued audio.
		if (job.kind === "cover") peer.queue.unshift(job);
		else peer.queue.push(job);
		this.pump(peer);
	}

	private pump(peer: SlavePeer) {
		if (peer.closed || peer.active || !peer.data || !peer.data.isOpen()) return;
		const job = peer.queue.shift();
		if (!job) return;
		const tx = ++this.txCounter;
		peer.active = { job, tx, name: "", bytes: 0, size: 0 };
		this.runTransfer(peer, peer.active)
			.catch((err: Error) => {
				this.sendData(peer, { t: "tx-error", tx, slotId: job.slotId, kind: job.kind, e: err.message });
			})
			.finally(() => {
				peer.active = null;
				this.pump(peer);
			});
	}

	private async runTransfer(peer: SlavePeer, transfer: ActiveTransfer) {
		const { job, tx } = transfer;
		if (job.kind === "cover") {
			const cover = await this.engine.getCoverArt(job.torrentId, job.slotId, job.folder);
			if (!cover) throw new Error("No cover art available");
			transfer.name = "cover";
			transfer.size = cover.buffer.length;
			this.sendData(peer, { t: "tx-begin", tx, kind: "cover", slotId: job.slotId, size: cover.buffer.length, mime: cover.mime, name: "cover" });
			await this.sendBytes(peer, transfer, cover.buffer);
			if (!job.cancelled && !peer.closed) this.sendData(peer, { t: "tx-end", tx, bytes: transfer.bytes });
			return;
		}

		const slot = this.engine.getSlotForStream(job.slotId, { strict: true });
		if (!slot || slot.torrent.destroyed) throw new Error("Track is no longer available on the desktop");
		const file = slot.file;
		transfer.name = file.name;
		transfer.size = file.length;
		const type = mime.lookup(file.name) || "audio/mpeg";
		this.sendData(peer, { t: "tx-begin", tx, kind: "track", slotId: job.slotId, size: file.length, mime: type, name: file.name });

		const stream = file.createReadStream();
		try {
			for await (const chunk of stream) {
				if (job.cancelled || peer.closed) break;
				await this.sendBytes(peer, transfer, chunk as Uint8Array);
			}
		} finally {
			stream.destroy();
		}
		if (!job.cancelled && !peer.closed) this.sendData(peer, { t: "tx-end", tx, bytes: transfer.bytes });
	}

	private async sendBytes(peer: SlavePeer, transfer: ActiveTransfer, data: Uint8Array) {
		for (let offset = 0; offset < data.byteLength; offset += RTC_CHUNK_BYTES) {
			if (transfer.job.cancelled || peer.closed) return;
			const channel = peer.data;
			if (!channel || !channel.isOpen()) throw new Error("Data channel closed");
			while (channel.bufferedAmount() > RTC_BUFFER_HIGH_WATER) {
				await this.waitForLowWater(peer);
				if (transfer.job.cancelled || peer.closed) return;
			}
			const piece = data.subarray(offset, Math.min(offset + RTC_CHUNK_BYTES, data.byteLength));
			channel.sendMessageBinary(encodeFrame(transfer.tx, piece));
			transfer.bytes += piece.byteLength;
		}
	}

	private waitForLowWater(peer: SlavePeer): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(done, LOW_WATER_POLL_MS);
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
		if (peer.active) peer.active.job.cancelled = true;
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
		for (const peer of this.peers.values()) {
			const active = peer.active;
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
				currentTransfer:
					active && !active.job.cancelled
						? { kind: active.job.kind, name: active.name, bytes: active.bytes, size: active.size }
						: null,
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
		if (this.available) {
			try {
				cleanupNativeWebRtc();
			} catch {}
		}
	}
}
