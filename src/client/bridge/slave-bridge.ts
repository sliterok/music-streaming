import {
	PRIORITY_BACKGROUND,
	PRIORITY_PLAYBACK,
	RTC_CONTROL_LABEL,
	RTC_DATA_LABEL,
	RTC_PROTOCOL_VERSION,
	decodeFrame,
	parseMasterMessage,
	type MasterToSlaveMessage,
	type RpcMethod,
	type RpcParams,
	type RpcResults,
	type SlaveToMasterMessage,
} from "../../shared/rtc-protocol.ts";
import type {
	EngineStatus,
	IceServerEntry,
	PlaybackReport,
	ReleaseFilesPayload,
	ReleaseRef,
	SignalMessage,
	TrackInfo,
	TransportPath,
} from "../../shared/types.ts";
import { vds } from "../api/vds.ts";
import { myDeviceName } from "../lib/device.ts";
import {
	NORMAL_POLICY,
	RemoteMediaStore,
	SAVER_POLICY,
	detectMeteredConnection,
	onConnectionChange,
	type MediaTransferSnapshot,
	type TransferSink,
} from "./remote-media.ts";
import { RemoteStreamHost } from "./remote-stream-host.ts";
import type { EngineBridge } from "./types.ts";

export type RemoteLinkState = "idle" | "waiting" | "connecting" | "connected" | "kicked";

/** `auto`: save data on metered / cellular connections. */
export type DataSaverSetting = "auto" | "on" | "off";

export type RemoteTransferInfo = MediaTransferSnapshot;

export interface RemoteLinkSnapshot {
	state: RemoteLinkState;
	/** The VDS signaling socket is open. */
	signaling: boolean;
	masterOnline: boolean;
	masterName: string | null;
	path: TransportPath;
	bytesReceived: number;
	rateBps: number;
	rttMs: number | null;
	connectedAt: number | null;
	error: string | null;
	transfer: RemoteTransferInfo | null;
	/** Audio streams progressively through the service worker (else whole-file downloads). */
	streaming: boolean;
	/** Data-saving limits are in effect (setting, or a metered connection on `auto`). */
	dataSaver: boolean;
	dataSaverSetting: DataSaverSetting;
}

export interface SlaveBridgeEvents {
	onStatus(status: EngineStatus): void;
	onLinkChange(snapshot: RemoteLinkSnapshot): void;
}

interface PendingRpc {
	resolve(value: unknown): void;
	reject(err: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

interface PendingTransfer {
	sink: TransferSink;
}

interface BlobEntry {
	slotId: number;
	url: string | null;
	promise: Promise<string>;
	resolve(url: string): void;
	reject(err: Error): void;
	settled: boolean;
	usedAt: number;
	cancel: { cancelled: boolean };
	/** Transfer in flight (covers). */
	rid: number | null;
}

const DATA_SAVER_KEY = "radio_data_saver";
const FALLBACK_ICE: IceServerEntry[] = [{ urls: "stun:stun.cloudflare.com:3478" }];
const SIGNAL_RETRY_BASE_MS = 2000;
const SIGNAL_RETRY_MAX_MS = 30000;
const PEER_CONNECT_TIMEOUT_MS = 25000;
const PEER_RETRY_MS = 4000;
const DISCONNECTED_GRACE_MS = 8000;
const RPC_TIMEOUT_MS = 20000;
const SLOW_RPC_TIMEOUT_MS = 90000;
const LINK_WAIT_MS = 15000;
const STATS_INTERVAL_MS = 1500;
const MAX_COVERS = 4;
/** WebSocket close code the VDS uses when the desktop disconnects this device. */
const CLOSE_KICKED = 4001;

const SLOW_METHODS: ReadonlySet<RpcMethod> = new Set<RpcMethod>(["play", "inspect", "skip", "skipRelease", "candidates"]);

class LinkError extends Error {}

function readDataSaverSetting(): DataSaverSetting {
	try {
		const value = localStorage.getItem(DATA_SAVER_KEY);
		return value === "on" || value === "off" ? value : "auto";
	} catch {
		return "auto";
	}
}

/**
 * Turns this browser into a Slave of the user's desktop (Master): the VDS only
 * relays the WebRTC handshake, then engine control and audio bytes flow over
 * DataChannels straight from the desktop (or via TURN when no direct path exists).
 */
export class SlaveBridge implements EngineBridge {
	readonly kind = "slave" as const;

	private ws: WebSocket | null = null;
	private signalRetryDelay = SIGNAL_RETRY_BASE_MS;
	private signalTimer: ReturnType<typeof setTimeout> | null = null;

	private pc: RTCPeerConnection | null = null;
	private control: RTCDataChannel | null = null;
	private peerStarting = false;
	private pendingCandidates: RTCIceCandidateInit[] = [];
	private peerTimer: ReturnType<typeof setTimeout> | null = null;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private statsTimer: ReturnType<typeof setInterval> | null = null;
	private lastStatsBytes = 0;
	private lastStatsAt = 0;

	private rpcSeq = 0;
	private readonly pendingRpc = new Map<number, PendingRpc>();
	private readyWaiters: Array<{ resolve(): void; reject(err: Error): void }> = [];

	private ridSeq = 0;
	private readonly transfers = new Map<number, PendingTransfer>();
	/** Whole-file Blob URLs (download mode, when the service worker cannot stream). */
	private readonly blobs = new Map<number, BlobEntry>();
	private readonly covers = new Map<number, BlobEntry>();
	private readonly media: RemoteMediaStore;
	private readonly streamHost: RemoteStreamHost;
	/** Slots the player could not stream; they are delivered as whole files instead. */
	private readonly downloadOnly = new Set<number>();
	private unsubscribeConnection: (() => void) | null = null;

	private snapshot: RemoteLinkSnapshot = {
		state: "idle",
		signaling: false,
		masterOnline: false,
		masterName: null,
		path: "connecting",
		bytesReceived: 0,
		rateBps: 0,
		rttMs: null,
		connectedAt: null,
		error: null,
		transfer: null,
		streaming: RemoteStreamHost.isSupported(),
		dataSaver: false,
		dataSaverSetting: readDataSaverSetting(),
	};
	private lastStatus: EngineStatus | null = null;
	private disposed = false;
	private readonly events: SlaveBridgeEvents;

	constructor(events: SlaveBridgeEvents) {
		this.events = events;
		this.media = new RemoteMediaStore(
			{
				trackInfo: (slotId) => this.rpc("trackInfo", { slotId }) as Promise<TrackInfo>,
				requestRange: (slotId, start, end, prio, sink) => this.requestRange(slotId, start, end, prio, sink),
				waitForLink: () => this.waitForLink(),
			},
			(transfer) => this.patch({ transfer }),
		);
		this.streamHost = new RemoteStreamHost(this.media);
		this.applyDataPolicy(false);
	}

	static isSupported(): boolean {
		return typeof RTCPeerConnection !== "undefined" && typeof WebSocket !== "undefined";
	}

	start() {
		this.disposed = false;
		this.streamHost.start();
		this.unsubscribeConnection?.();
		this.unsubscribeConnection = onConnectionChange(() => this.applyDataPolicy());
		this.connectSignaling();
	}

	/** Mobile data saver: `auto` follows the connection type / the OS data-saver switch. */
	setDataSaver(setting: DataSaverSetting) {
		try {
			localStorage.setItem(DATA_SAVER_KEY, setting);
		} catch {}
		this.snapshot = { ...this.snapshot, dataSaverSetting: setting };
		this.applyDataPolicy();
	}

	private applyDataPolicy(emit = true) {
		const setting = this.snapshot.dataSaverSetting;
		const saver = setting === "on" || (setting === "auto" && detectMeteredConnection());
		this.media.setPolicy(saver ? SAVER_POLICY : NORMAL_POLICY);
		this.snapshot = { ...this.snapshot, dataSaver: saver };
		if (emit) this.events.onLinkChange(this.snapshot);
	}

	get dataPolicy() {
		return this.media.policy;
	}

	getSnapshot(): RemoteLinkSnapshot {
		return this.snapshot;
	}

	get isLinked(): boolean {
		return this.snapshot.state === "connected";
	}

	/** Retries after being disconnected by the desktop or after a failed attempt. */
	reconnect() {
		// A kick blocks automatic reconnects; an explicit request lifts it.
		this.patch({ error: null, state: this.snapshot.state === "kicked" ? "waiting" : this.snapshot.state });
		this.signalRetryDelay = SIGNAL_RETRY_BASE_MS;
		if (!this.ws) this.connectSignaling();
		else if (this.snapshot.masterOnline) void this.startPeer();
	}

	dispose() {
		this.disposed = true;
		if (this.signalTimer) clearTimeout(this.signalTimer);
		this.signalTimer = null;
		const ws = this.ws;
		this.ws = null;
		try {
			ws?.close();
		} catch {}
		this.teardownPeer(new LinkError("Remote streaming stopped"));
		this.unsubscribeConnection?.();
		this.unsubscribeConnection = null;
		this.media.dispose();
		for (const entry of this.blobs.values()) this.dropEntry(entry);
		for (const entry of this.covers.values()) this.dropEntry(entry);
		this.blobs.clear();
		this.covers.clear();
		this.patch({ state: "idle", signaling: false, masterOnline: false, transfer: null });
	}

	// ==================== EngineBridge ====================

	getStatus = async () => {
		const status = await this.rpc("status", undefined);
		this.lastStatus = status;
		return status;
	};
	getCurrentFiles = () => this.rpc("files", undefined) as Promise<ReleaseFilesPayload>;
	enqueueCandidates = (body: RpcParams["candidates"]) => this.rpc("candidates", body);
	setModes = (body: RpcParams["modes"]) => this.rpc("modes", body);
	skip = () => this.rpc("skip", undefined);
	skipRelease = () => this.rpc("skipRelease", undefined);
	play = (body: RpcParams["play"]) => this.rpc("play", body);
	inspect = (release: ReleaseRef) => this.rpc("inspect", { release });
	ack = async (body: RpcParams["ack"]) => {
		await this.rpc("ack", body);
	};
	claim = (body: RpcParams["claim"]) => this.rpc("claim", body);
	reportPlayback = async (report: PlaybackReport) => {
		if (!this.isLinked) return;
		await this.rpc("progress", report);
	};

	/**
	 * Streams through the service worker when it can (playback starts after the
	 * first blocks); otherwise the whole file is fetched into a Blob first.
	 */
	resolveTrackUrl = async (slotId: number): Promise<string> => {
		if (!this.downloadOnly.has(slotId) && (await this.streamHost.ready())) {
			// Validates the slot on the desktop and warms the cache before the element asks.
			await this.media.getTrack(slotId);
			if (!this.snapshot.streaming) this.patch({ streaming: true });
			return this.streamHost.urlFor(slotId);
		}
		if (this.snapshot.streaming && !this.streamHost.usable) this.patch({ streaming: false });
		return await this.downloadTrack(slotId, PRIORITY_PLAYBACK).promise;
	};

	preloadTrack(slotId: number, remainingSec: number): boolean {
		const policy = this.media.policy;
		if (policy.preloadLeadSec > 0 && remainingSec > policy.preloadLeadSec) return false;
		if (this.streamHost.usable && !this.downloadOnly.has(slotId)) {
			this.media.preloadHead(slotId).catch(() => {});
			return true;
		}
		// Download mode: the next track must arrive whole to start on time, if the policy allows.
		void this.media
			.getTrack(slotId)
			.then((track) => {
				if (track.info.size <= this.media.policy.fullPrefetchMaxBytes) this.downloadTrack(slotId, PRIORITY_BACKGROUND);
			})
			.catch(() => {});
		return true;
	}

	isPreloaded(slotId: number): boolean {
		if (this.streamHost.usable && !this.downloadOnly.has(slotId)) return this.media.hasHead(slotId);
		return this.blobs.get(slotId)?.url != null;
	}

	retainTracks(slotIds: number[]): void {
		this.media.retain(slotIds);
		const keep = new Set(slotIds);
		for (const [slotId, entry] of this.blobs) {
			if (keep.has(slotId)) continue;
			this.dropEntry(entry);
			this.blobs.delete(slotId);
		}
	}

	setPlayhead(slotId: number, position: number, duration: number): void {
		this.media.setPlayhead(slotId, position, duration);
	}

	streamFailed(slotId: number, beforePlayback: boolean): boolean {
		if (this.downloadOnly.has(slotId)) return false;
		this.downloadOnly.add(slotId);
		if (beforePlayback) {
			// The browser cannot play what the worker serves: download whole tracks from now on.
			this.streamHost.disable();
			this.patch({ streaming: false });
		}
		console.warn(`[Remote] Streaming slot ${slotId} failed; downloading it whole instead`);
		return true;
	}

	private downloadTrack(slotId: number, prio: number): BlobEntry {
		const existing = this.blobs.get(slotId);
		if (existing) {
			existing.usedAt = Date.now();
			return existing;
		}
		const entry = this.createEntry(slotId);
		this.blobs.set(slotId, entry);
		this.media
			.download(slotId, prio, entry.cancel)
			.then((blob) => entry.resolve(URL.createObjectURL(blob)))
			.catch((err: Error) => {
				entry.reject(err);
				if (this.blobs.get(slotId) === entry) this.blobs.delete(slotId);
			});
		return entry;
	}

	resolveCoverUrl = async (status: EngineStatus): Promise<string | null> => {
		const slotId = status.slotId;
		if (!slotId) return null;
		let entry = this.covers.get(slotId);
		if (!entry) {
			const created = this.createEntry(slotId);
			entry = created;
			this.covers.set(slotId, created);
			this.pruneCovers();
			void this.fetchCover(created, status);
		}
		entry.usedAt = Date.now();
		try {
			return await entry.promise;
		} catch {
			return null;
		}
	};

	private async fetchCover(entry: BlobEntry, status: EngineStatus) {
		try {
			await this.waitForLink();
		} catch (err) {
			entry.reject(err as Error);
			if (this.covers.get(entry.slotId) === entry) this.covers.delete(entry.slotId);
			return;
		}
		if (entry.settled) return;
		const chunks: Uint8Array[] = [];
		let mime = "image/jpeg";
		const rid = this.nextRid();
		entry.rid = rid;
		this.transfers.set(rid, {
			sink: {
				onBegin: (_size, type) => {
					mime = type || mime;
				},
				onData: (bytes) => chunks.push(bytes.slice()),
				onEnd: () => entry.resolve(URL.createObjectURL(new Blob(chunks as BlobPart[], { type: mime }))),
				onError: (err) => {
					entry.reject(err);
					if (this.covers.get(entry.slotId) === entry) this.covers.delete(entry.slotId);
				},
			},
		});
		const sent = this.sendControl({
			t: "get-cover",
			rid,
			slotId: entry.slotId,
			torrentId: status.dbId,
			folder: status.trackDir || "",
		});
		if (!sent) {
			this.transfers.delete(rid);
			entry.reject(new LinkError("Your desktop is not reachable right now"));
			if (this.covers.get(entry.slotId) === entry) this.covers.delete(entry.slotId);
		}
	}

	// ==================== Signaling ====================

	private connectSignaling() {
		if (this.disposed || this.ws) return;
		const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
		const url = `${proto}//${window.location.host}/api/signal?role=slave&device=${encodeURIComponent(myDeviceName)}`;
		let ws: WebSocket;
		try {
			ws = new WebSocket(url);
		} catch (err) {
			this.patch({ error: (err as Error).message });
			this.scheduleSignalRetry();
			return;
		}
		this.ws = ws;

		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.signalRetryDelay = SIGNAL_RETRY_BASE_MS;
			this.patch({ signaling: true, state: this.snapshot.state === "idle" ? "waiting" : this.snapshot.state });
		};
		ws.onmessage = (event: MessageEvent) => {
			if (this.ws !== ws || typeof event.data !== "string") return;
			let message: SignalMessage;
			try {
				message = JSON.parse(event.data) as SignalMessage;
			} catch {
				return;
			}
			this.handleSignal(message);
		};
		ws.onerror = () => {};
		ws.onclose = (event: CloseEvent) => {
			if (this.ws !== ws) return;
			this.ws = null;
			this.patch({ signaling: false });
			if (event.code === CLOSE_KICKED || this.snapshot.state === "kicked") {
				this.teardownPeer(new LinkError("Disconnected by the desktop app"));
				this.patch({ state: "kicked", error: event.reason || "Disconnected by the desktop app" });
				return;
			}
			// A live WebRTC link survives signaling blips; only reconnect the socket.
			if (!this.isLinked) this.patch({ state: "waiting", masterOnline: false });
			this.scheduleSignalRetry();
		};
	}

	private scheduleSignalRetry() {
		if (this.disposed || this.signalTimer) return;
		const delay = this.signalRetryDelay;
		this.signalRetryDelay = Math.min(SIGNAL_RETRY_MAX_MS, this.signalRetryDelay * 2);
		this.signalTimer = setTimeout(() => {
			this.signalTimer = null;
			this.connectSignaling();
		}, delay);
	}

	private sendSignal(message: SignalMessage) {
		const ws = this.ws;
		if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
	}

	private handleSignal(message: SignalMessage) {
		switch (message.type) {
			case "room-state": {
				this.patch({ masterOnline: message.masterOnline });
				if (message.masterOnline) {
					if (!this.pc && this.snapshot.state !== "kicked") void this.startPeer();
				} else if (!this.isLinked) {
					this.teardownPeer(new LinkError("Your desktop went offline"));
					this.patch({ state: "waiting" });
				}
				break;
			}
			case "rtc-answer": {
				const pc = this.pc;
				if (!pc || pc.signalingState !== "have-local-offer") return;
				pc.setRemoteDescription({ type: "answer", sdp: message.sdp })
					.then(() => this.flushCandidates())
					.catch((err: Error) => this.failPeer(`Desktop rejected the connection: ${err.message}`));
				break;
			}
			case "rtc-candidate": {
				const init: RTCIceCandidateInit = { candidate: message.candidate, sdpMid: message.sdpMid || "0" };
				if (this.pc?.remoteDescription) this.pc.addIceCandidate(init).catch(() => {});
				else this.pendingCandidates.push(init);
				break;
			}
			case "kicked":
				this.patch({ state: "kicked", error: message.reason || "Disconnected by the desktop app" });
				this.teardownPeer(new LinkError("Disconnected by the desktop app"));
				break;
			default:
				break;
		}
	}

	private flushCandidates() {
		const pc = this.pc;
		if (!pc) return;
		for (const init of this.pendingCandidates.splice(0)) pc.addIceCandidate(init).catch(() => {});
	}

	// ==================== Peer connection ====================

	private async startPeer() {
		if (this.peerStarting || this.disposed) return;
		this.peerStarting = true;
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
		this.teardownPeer(null);
		this.patch({ state: "connecting", path: "connecting", error: null });

		try {
			let iceServers = FALLBACK_ICE;
			try {
				const payload = await vds.getIceServers();
				if (Array.isArray(payload.iceServers) && payload.iceServers.length > 0) iceServers = payload.iceServers;
			} catch (err) {
				console.warn("[Remote] ICE server lookup failed, using public STUN:", (err as Error).message);
			}
			if (this.disposed || !this.snapshot.masterOnline) {
				this.patch({ state: "waiting" });
				return;
			}

			const pc = new RTCPeerConnection({ iceServers });
			this.pc = pc;
			const control = pc.createDataChannel(RTC_CONTROL_LABEL, { ordered: true });
			const data = pc.createDataChannel(RTC_DATA_LABEL, { ordered: true });
			data.binaryType = "arraybuffer";
			this.control = control;

			pc.onicecandidate = (event) => {
				if (this.pc !== pc || !event.candidate?.candidate) return;
				this.sendSignal({
					type: "rtc-candidate",
					candidate: event.candidate.candidate,
					sdpMid: event.candidate.sdpMid ?? "0",
				});
			};
			pc.onconnectionstatechange = () => this.onConnectionState(pc);

			control.onopen = () => {
				if (this.pc !== pc) return;
				this.sendControl({ t: "hello", version: RTC_PROTOCOL_VERSION, deviceName: myDeviceName });
				this.markConnected();
			};
			control.onmessage = (event: MessageEvent) => {
				if (this.pc === pc && typeof event.data === "string") this.handleControl(event.data);
			};
			control.onclose = () => {
				if (this.pc === pc) this.failPeer("Connection to the desktop closed");
			};
			data.onmessage = (event: MessageEvent) => {
				if (this.pc === pc) this.handleData(event.data as string | ArrayBuffer);
			};
			data.onclose = () => {
				if (this.pc === pc) this.failPeer("Connection to the desktop closed");
			};

			const offer = await pc.createOffer();
			await pc.setLocalDescription(offer);
			if (this.pc !== pc) return;
			this.sendSignal({ type: "rtc-offer", sdp: pc.localDescription?.sdp || offer.sdp || "" });

			this.peerTimer = setTimeout(() => {
				if (this.pc === pc && !this.isLinked) this.failPeer("Timed out connecting to your desktop");
			}, PEER_CONNECT_TIMEOUT_MS);
		} catch (err) {
			this.failPeer(`WebRTC setup failed: ${(err as Error).message}`);
		} finally {
			this.peerStarting = false;
		}
	}

	private onConnectionState(pc: RTCPeerConnection) {
		if (this.pc !== pc) return;
		const state = pc.connectionState;
		if (state === "failed" || state === "closed") {
			this.failPeer(state === "failed" ? "No network path to your desktop (TURN may be required)" : "Connection closed");
		} else if (state === "disconnected") {
			if (this.peerTimer) clearTimeout(this.peerTimer);
			this.peerTimer = setTimeout(() => {
				if (this.pc === pc && pc.connectionState !== "connected") this.failPeer("Lost connection to your desktop");
			}, DISCONNECTED_GRACE_MS);
		} else if (state === "connected") {
			void this.sampleStats();
		}
	}

	private markConnected() {
		if (this.peerTimer) clearTimeout(this.peerTimer);
		this.peerTimer = null;
		this.lastStatsBytes = 0;
		this.lastStatsAt = performance.now();
		this.patch({ state: "connected", connectedAt: Date.now(), error: null, bytesReceived: 0, rateBps: 0 });
		for (const waiter of this.readyWaiters.splice(0)) waiter.resolve();
		if (this.statsTimer) clearInterval(this.statsTimer);
		this.statsTimer = setInterval(() => void this.sampleStats(), STATS_INTERVAL_MS);
		void this.sampleStats();
	}

	private failPeer(reason: string) {
		if (!this.pc && this.snapshot.state !== "connecting") return;
		this.teardownPeer(new LinkError(reason));
		if (this.snapshot.state === "kicked" || this.disposed) return;
		this.patch({ state: this.snapshot.masterOnline ? "connecting" : "waiting", error: reason, path: "connecting" });
		if (this.snapshot.masterOnline && !this.retryTimer) {
			this.retryTimer = setTimeout(() => {
				this.retryTimer = null;
				if (this.snapshot.masterOnline && !this.pc) void this.startPeer();
			}, PEER_RETRY_MS);
		}
	}

	private teardownPeer(reason: LinkError | null) {
		if (this.peerTimer) clearTimeout(this.peerTimer);
		this.peerTimer = null;
		if (this.statsTimer) clearInterval(this.statsTimer);
		this.statsTimer = null;
		const pc = this.pc;
		this.pc = null;
		this.control = null;
		this.pendingCandidates = [];
		if (pc) {
			pc.onicecandidate = null;
			pc.onconnectionstatechange = null;
			try {
				pc.close();
			} catch {}
		}

		const error = reason ?? new LinkError("Reconnecting to your desktop");
		for (const [id, pending] of this.pendingRpc) {
			clearTimeout(pending.timer);
			pending.reject(error);
			this.pendingRpc.delete(id);
		}
		for (const waiter of this.readyWaiters.splice(0)) waiter.reject(error);
		// Transfers die with the link; the media cache re-requests what it still needs once it is back.
		const transfers = [...this.transfers.values()];
		this.transfers.clear();
		for (const transfer of transfers) transfer.sink.onError(error);
	}

	private waitForLink(timeoutMs = LINK_WAIT_MS): Promise<void> {
		if (this.isLinked && this.control?.readyState === "open") return Promise.resolve();
		if (this.snapshot.state === "kicked") return Promise.reject(new LinkError("Disconnected by the desktop app"));
		return new Promise((resolve, reject) => {
			const waiter = {
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
				reject: (err: Error) => {
					clearTimeout(timer);
					reject(err);
				},
			};
			const timer = setTimeout(() => {
				this.readyWaiters = this.readyWaiters.filter((w) => w !== waiter);
				reject(new LinkError("Your desktop is not reachable right now"));
			}, timeoutMs);
			this.readyWaiters.push(waiter);
		});
	}

	// ==================== Control channel ====================

	private sendControl(message: SlaveToMasterMessage): boolean {
		const channel = this.control;
		if (!channel || channel.readyState !== "open") return false;
		try {
			channel.send(JSON.stringify(message));
			return true;
		} catch {
			return false;
		}
	}

	private async rpc<M extends RpcMethod>(method: M, params: RpcParams[M]): Promise<RpcResults[M]> {
		await this.waitForLink();
		const id = ++this.rpcSeq;
		const timeoutMs = SLOW_METHODS.has(method) ? SLOW_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS;
		return await new Promise<RpcResults[M]>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pendingRpc.delete(id);
				reject(new Error("Your desktop did not respond in time"));
			}, timeoutMs);
			this.pendingRpc.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
			const message: SlaveToMasterMessage = params === undefined ? { t: "rpc", id, m: method } : { t: "rpc", id, m: method, p: params };
			if (!this.sendControl(message)) {
				clearTimeout(timer);
				this.pendingRpc.delete(id);
				reject(new LinkError("Your desktop is not reachable right now"));
			}
		});
	}

	private handleControl(raw: string) {
		const message = parseMasterMessage(raw);
		if (!message) return;
		switch (message.t) {
			case "welcome":
				this.patch({ masterName: message.masterName || "Desktop" });
				if ((message.version || 0) < RTC_PROTOCOL_VERSION) {
					this.patch({ error: "Your desktop app is out of date: update Torrent Radio Desktop to stream to this device" });
				}
				break;
			case "status":
				this.lastStatus = message.s;
				this.events.onStatus(message.s);
				break;
			case "rpc-res": {
				const pending = this.pendingRpc.get(message.id);
				if (!pending) return;
				clearTimeout(pending.timer);
				this.pendingRpc.delete(message.id);
				if (message.ok) pending.resolve(message.r);
				else pending.reject(new Error(message.e || "Desktop request failed"));
				break;
			}
			default:
				this.handleTransferMessage(message);
		}
	}

	// ==================== Transfers ====================

	private nextRid(): number {
		this.ridSeq = (this.ridSeq % 0x7fffffff) + 1;
		return this.ridSeq;
	}

	/** Asks the desktop for bytes `start..end` of a slot's file; returns a cancel function. */
	private requestRange(slotId: number, start: number, end: number, prio: number, sink: TransferSink): () => void {
		const rid = this.nextRid();
		this.transfers.set(rid, { sink });
		if (!this.sendControl({ t: "get-range", rid, slotId, start, end, prio })) {
			this.transfers.delete(rid);
			// Reported asynchronously, like every other transfer outcome.
			queueMicrotask(() => sink.onError(new LinkError("Your desktop is not reachable right now")));
			return () => {};
		}
		return () => {
			if (this.transfers.delete(rid)) this.sendControl({ t: "cancel", rid });
		};
	}

	private createEntry(slotId: number): BlobEntry {
		let resolve!: (url: string) => void;
		let reject!: (err: Error) => void;
		const promise = new Promise<string>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		// Callers may drop interest before the transfer finishes.
		promise.catch(() => {});
		const entry: BlobEntry = {
			slotId,
			url: null,
			promise,
			settled: false,
			usedAt: Date.now(),
			cancel: { cancelled: false },
			rid: null,
			resolve: (url) => {
				if (entry.settled) {
					URL.revokeObjectURL(url);
					return;
				}
				entry.settled = true;
				entry.url = url;
				resolve(url);
			},
			reject: (err) => {
				if (entry.settled) return;
				entry.settled = true;
				reject(err);
			},
		};
		return entry;
	}

	private dropEntry(entry: BlobEntry) {
		entry.cancel.cancelled = true;
		if (!entry.settled && entry.rid !== null && this.transfers.delete(entry.rid)) {
			this.sendControl({ t: "cancel", rid: entry.rid });
		}
		entry.reject(new LinkError("Transfer cancelled"));
		if (entry.url) URL.revokeObjectURL(entry.url);
		entry.url = null;
	}

	private pruneCovers() {
		if (this.covers.size <= MAX_COVERS) return;
		const oldest = Array.from(this.covers.values()).sort((a, b) => a.usedAt - b.usedAt);
		for (const entry of oldest.slice(0, this.covers.size - MAX_COVERS)) {
			this.dropEntry(entry);
			this.covers.delete(entry.slotId);
		}
	}

	private handleData(raw: string | ArrayBuffer) {
		if (typeof raw === "string") {
			const message = parseMasterMessage(raw);
			if (message) this.handleTransferMessage(message);
			return;
		}
		const frame = decodeFrame(raw);
		if (!frame) return;
		this.transfers.get(frame.rid)?.sink.onData(frame.payload);
	}

	private handleTransferMessage(message: MasterToSlaveMessage) {
		switch (message.t) {
			case "tx-begin":
				this.transfers.get(message.rid)?.sink.onBegin?.(message.size, message.mime);
				break;
			case "tx-end": {
				const transfer = this.transfers.get(message.rid);
				if (!transfer) return;
				this.transfers.delete(message.rid);
				transfer.sink.onEnd();
				break;
			}
			case "tx-error": {
				const transfer = this.transfers.get(message.rid);
				if (!transfer) return;
				this.transfers.delete(message.rid);
				transfer.sink.onError(new Error(message.e || "Transfer failed"));
				break;
			}
			default:
				break;
		}
	}

	// ==================== Stats ====================

	private async sampleStats() {
		const pc = this.pc;
		if (!pc || !this.isLinked) return;
		let report: RTCStatsReport;
		try {
			report = await pc.getStats();
		} catch {
			return;
		}
		if (this.pc !== pc) return;

		type Stat = Record<string, unknown> & { id: string; type: string };
		const stats = new Map<string, Stat>();
		report.forEach((value) => stats.set((value as Stat).id, value as Stat));

		let pair: Stat | undefined;
		for (const stat of stats.values()) {
			if (stat.type === "transport" && typeof stat.selectedCandidatePairId === "string") {
				pair = stats.get(stat.selectedCandidatePairId);
				if (pair) break;
			}
		}
		if (!pair) {
			for (const stat of stats.values()) {
				if (stat.type !== "candidate-pair") continue;
				if (stat.selected === true || (stat.nominated === true && stat.state === "succeeded")) {
					pair = stat;
					break;
				}
			}
		}
		if (!pair) return;

		const local = stats.get(String(pair.localCandidateId));
		const remote = stats.get(String(pair.remoteCandidateId));
		const relayed = local?.candidateType === "relay" || remote?.candidateType === "relay";
		const bytes = Number(pair.bytesReceived) || 0;
		const now = performance.now();
		const elapsed = Math.max(1, now - this.lastStatsAt);
		const rate = bytes >= this.lastStatsBytes ? ((bytes - this.lastStatsBytes) * 1000) / elapsed : 0;
		this.lastStatsBytes = bytes;
		this.lastStatsAt = now;
		const rtt = Number(pair.currentRoundTripTime);
		this.patch({
			path: relayed ? "turn" : "direct",
			bytesReceived: bytes,
			rateBps: rate,
			rttMs: Number.isFinite(rtt) ? Math.round(rtt * 1000) : null,
		});
	}

	private patch(partial: Partial<RemoteLinkSnapshot>) {
		this.snapshot = { ...this.snapshot, ...partial };
		this.events.onLinkChange(this.snapshot);
	}

	get latestStatus(): EngineStatus | null {
		return this.lastStatus;
	}
}
