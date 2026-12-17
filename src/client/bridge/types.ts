import type { RpcParams } from "../../shared/rtc-protocol.ts";
import type { EngineStatus, PlaybackReport, ReleaseFilesPayload, ReleaseRef } from "../../shared/types.ts";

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
	/** Moves on to another release, even when the current one has tracks left. */
	skipRelease(): Promise<EngineStatus>;
	play(body: RpcParams["play"]): Promise<EngineStatus>;
	inspect(release: ReleaseRef): Promise<ReleaseFilesPayload>;
	ack(body: RpcParams["ack"]): Promise<void>;
	claim(body: RpcParams["claim"]): Promise<EngineStatus>;
	/** Shares this device's playhead so the account's other devices can follow it. */
	reportPlayback(report: PlaybackReport): Promise<void>;
	/** A URL the persistent <audio> element can play for this slot. */
	resolveTrackUrl(slotId: number): Promise<string>;
	/**
	 * Fetches the start of an upcoming slot so it begins without a gap, if the
	 * bridge's data policy allows it with `remainingSec` left of the current
	 * track. Returns false when it is too early.
	 */
	preloadTrack(slotId: number, remainingSec: number): boolean;
	/** Whether `preloadTrack` has nothing left to do for this slot. */
	isPreloaded(slotId: number): boolean;
	/** Lets the bridge free tracks that are no longer needed. */
	retainTracks(slotIds: number[]): void;
	/** Where the player is in a slot; bounds how far ahead remote audio is fetched. */
	setPlayhead(slotId: number, position: number, duration: number): void;
	/**
	 * The player could not use the URL for this slot (`beforePlayback`: it never
	 * started). Returns true when the bridge has another way to deliver it, which
	 * `resolveTrackUrl` then uses.
	 */
	streamFailed(slotId: number, beforePlayback: boolean): boolean;
	resolveCoverUrl(status: EngineStatus): Promise<string | null>;
}
