import type { RpcParams } from "../../shared/rtc-protocol.ts";
import type { EngineStatus, ReleaseFilesPayload, ReleaseRef } from "../../shared/types.ts";

/**
 * The UI's view of a BitTorrent engine: either the desktop engine on
 * 127.0.0.1 (local) or a desktop reached over WebRTC from another device (slave).
 */
export interface EngineBridge {
	readonly kind: "local" | "slave";
	getStatus(): Promise<EngineStatus>;
	getCurrentFiles(): Promise<ReleaseFilesPayload>;
	enqueueCandidates(body: RpcParams["candidates"]): Promise<EngineStatus>;
	setModes(body: RpcParams["modes"]): Promise<EngineStatus>;
	skip(): Promise<EngineStatus>;
	play(body: RpcParams["play"]): Promise<EngineStatus>;
	inspect(release: ReleaseRef): Promise<ReleaseFilesPayload>;
	ack(body: RpcParams["ack"]): Promise<void>;
	claim(body: RpcParams["claim"]): Promise<EngineStatus>;
	/** A URL the persistent <audio> element can play for this slot. */
	resolveTrackUrl(slotId: number): Promise<string>;
	/** Starts fetching an upcoming slot so the next track starts instantly. */
	prefetchTrack(slotId: number): void;
	/** Lets the bridge free cached tracks that are no longer needed. */
	retainTracks(slotIds: number[]): void;
	resolveCoverUrl(status: EngineStatus): Promise<string | null>;
}
