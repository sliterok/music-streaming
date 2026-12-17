import { createSilentWavUrl } from "../lib/silence.ts";

/**
 * Owns the app's single, persistent <audio> element.
 *
 * Windows SMTC (and Android's media notification) drop the session as soon as
 * no media element is playing, which used to happen on every track switch.
 * To keep the session alive we:
 *  - never clear `src`, only swap it to the next track's URL;
 *  - play a looping silent clip on a second element from shortly before a
 *    track ends (or a switch starts) until the next track is actually playing;
 *  - mutate one MediaMetadata object in place and never report "none".
 */

const IS_IOS =
	/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
/** Seconds before a natural track end at which the keepalive takes over. */
const PREROLL_SEC = 1.5;
/** Grace after the new track reports `playing` before the keepalive stops. */
const RELEASE_DELAY_MS = 250;
/** Upper bound for holding a silent session while a track buffers. */
const MAX_HOLD_MS = 90_000;

export interface TrackMetadata {
	title: string;
	artist: string;
	album: string;
	artworkUrl: string | null;
}

export class AudioEngine {
	readonly el: HTMLAudioElement;
	private readonly keepalive: HTMLAudioElement;
	private keepaliveActive = false;
	private releaseTimer: ReturnType<typeof setTimeout> | null = null;
	private holdTimer: ReturnType<typeof setTimeout> | null = null;
	private metadataKey = "";
	/** Position to jump to once the current source's metadata is known. */
	private pendingSeek: number | null = null;
	/** True while the app is between tracks; suppresses pause bookkeeping. */
	transitioning = false;
	/** The controller vetoes the end-of-track pre-roll (e.g. single-track loop). */
	allowPreroll: () => boolean = () => true;

	constructor() {
		this.el = document.createElement("audio");
		this.el.preload = "auto";
		this.el.setAttribute("playsinline", "");
		this.el.style.display = "none";
		document.body.appendChild(this.el);

		this.keepalive = document.createElement("audio");
		this.keepalive.loop = true;
		this.keepalive.preload = "auto";
		this.keepalive.setAttribute("playsinline", "");
		this.keepalive.style.display = "none";
		this.keepalive.src = createSilentWavUrl(10);
		document.body.appendChild(this.keepalive);

		this.el.addEventListener("playing", () => {
			this.transitioning = false;
			this.scheduleRelease();
		});
		this.el.addEventListener("timeupdate", () => this.checkPreroll());
		this.el.addEventListener("loadedmetadata", () => this.applyPendingSeek());
	}

	get hasSource(): boolean {
		return Boolean(this.el.currentSrc || this.el.getAttribute("src"));
	}

	get duration(): number {
		const d = this.el.duration;
		return Number.isFinite(d) && d > 0 ? d : 0;
	}

	/**
	 * Swaps the source in place (the element is never emptied); `startAt`
	 * resumes mid-track. The same URL is reloaded only after an error.
	 */
	load(url: string, startAt = 0) {
		this.transitioning = true;
		if (this.el.getAttribute("src") !== url || this.el.error) this.el.src = url;
		this.pendingSeek = startAt > 0.5 ? startAt : null;
		this.applyPendingSeek();
	}

	/** Jumps to a position, as soon as the source's duration is known. */
	seek(seconds: number) {
		this.pendingSeek = Math.max(0, seconds);
		this.applyPendingSeek();
	}

	private applyPendingSeek() {
		const target = this.pendingSeek;
		if (target === null || this.el.readyState < HTMLMediaElement.HAVE_METADATA) return;
		this.pendingSeek = null;
		const duration = this.duration;
		// Landing on the very end would just fire `ended`.
		this.el.currentTime = duration > 0 ? Math.min(target, Math.max(0, duration - 1)) : target;
	}

	async play(): Promise<void> {
		await this.el.play();
	}

	pause() {
		this.releaseSession();
		this.transitioning = false;
		this.el.pause();
	}

	/** Starts the silent keepalive so the OS media session survives a gap. */
	holdSession() {
		if (this.releaseTimer) clearTimeout(this.releaseTimer);
		this.releaseTimer = null;
		if (this.holdTimer) clearTimeout(this.holdTimer);
		this.holdTimer = setTimeout(() => this.releaseSession(), MAX_HOLD_MS);
		if (this.keepaliveActive) return;
		this.keepaliveActive = true;
		this.keepalive.currentTime = 0;
		this.keepalive.play().catch(() => {
			this.keepaliveActive = false;
		});
	}

	releaseSession() {
		if (this.releaseTimer) clearTimeout(this.releaseTimer);
		this.releaseTimer = null;
		if (this.holdTimer) clearTimeout(this.holdTimer);
		this.holdTimer = null;
		if (!this.keepaliveActive) return;
		this.keepaliveActive = false;
		this.keepalive.pause();
	}

	private scheduleRelease() {
		if (!this.keepaliveActive) return;
		if (this.releaseTimer) clearTimeout(this.releaseTimer);
		this.releaseTimer = setTimeout(() => {
			this.releaseTimer = null;
			if (!this.el.paused) this.releaseSession();
		}, RELEASE_DELAY_MS);
	}

	private checkPreroll() {
		const duration = this.duration;
		if (!duration || this.el.paused) return;
		const remaining = duration - this.el.currentTime;
		if (remaining <= PREROLL_SEC) {
			// iOS may pause the main element when a second one starts; there the
			// keepalive starts on `ended` instead.
			if (!IS_IOS && !this.keepaliveActive && this.allowPreroll()) this.holdSession();
		} else if (remaining > PREROLL_SEC + 1.5 && this.keepaliveActive && !this.transitioning && !this.releaseTimer) {
			// The user seeked back from the end.
			this.releaseSession();
		}
	}

	// ==================== Media Session ====================

	setMetadata(meta: TrackMetadata) {
		if (!("mediaSession" in navigator)) return;
		const key = `${meta.title}\u0000${meta.artist}\u0000${meta.album}\u0000${meta.artworkUrl ?? ""}`;
		if (key === this.metadataKey && navigator.mediaSession.metadata) return;
		this.metadataKey = key;

		const artwork: MediaImage[] = meta.artworkUrl
			? [{ src: meta.artworkUrl, sizes: "512x512" }]
			: [96, 128, 192, 256, 384, 512].map((size) => ({
					src: new URL(`/api/artwork?size=${size}`, window.location.origin).href,
					sizes: `${size}x${size}`,
					type: "image/svg+xml",
				}));

		const current = navigator.mediaSession.metadata;
		if (current) {
			// In-place updates keep the OS session (and its controls) alive.
			current.title = meta.title;
			current.artist = meta.artist;
			current.album = meta.album;
			current.artwork = artwork;
		} else {
			navigator.mediaSession.metadata = new MediaMetadata({
				title: meta.title,
				artist: meta.artist,
				album: meta.album,
				artwork,
			});
		}
	}

	setPlaybackState(playing: boolean) {
		if (!("mediaSession" in navigator)) return;
		navigator.mediaSession.playbackState = playing ? "playing" : "paused";
	}

	updatePositionState() {
		if (!("mediaSession" in navigator) || !("setPositionState" in navigator.mediaSession)) return;
		const duration = this.duration;
		if (!duration) return;
		try {
			navigator.mediaSession.setPositionState({
				duration,
				playbackRate: this.el.playbackRate || 1,
				position: Math.min(this.el.currentTime || 0, duration),
			});
		} catch {}
	}

	/** Max buffered end covering the playhead, as a 0..1 fraction. */
	bufferedFraction(): number {
		const duration = this.duration;
		if (!duration) return 0;
		const cur = this.el.currentTime || 0;
		let maxEnd = 0;
		const ranges = this.el.buffered;
		for (let i = 0; i < ranges.length; i++) {
			if (ranges.start(i) <= cur) maxEnd = Math.max(maxEnd, ranges.end(i));
		}
		return Math.min(1, maxEnd / duration);
	}
}
