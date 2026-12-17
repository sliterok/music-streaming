import type { RemoteMediaStore } from "./remote-media.ts";

/**
 * Page side of remote-stream-sw.ts: registers the worker and serves the
 * byte ranges it asks for from the WebRTC media cache.
 */

const PULL_CHUNK_BYTES = 256 * 1024;
const CONTROL_WAIT_MS = 4000;

interface OpenMessage {
	type: "remote-stream:open";
	slotId: number;
	key: string;
	start: number | null;
	end: number | null;
	suffix: number | null;
}

function randomKey(): string {
	const bytes = new Uint8Array(9);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class RemoteStreamHost {
	/** Ties worker requests to this tab (another tab may run its own link). */
	readonly key = randomKey();
	private readonly media: RemoteMediaStore;
	private started = false;
	private failed = false;

	constructor(media: RemoteMediaStore) {
		this.media = media;
	}

	static isSupported(): boolean {
		return (
			typeof navigator !== "undefined" &&
			"serviceWorker" in navigator &&
			window.isSecureContext &&
			typeof ReadableStream === "function" &&
			typeof MessageChannel === "function"
		);
	}

	start() {
		if (this.started || !RemoteStreamHost.isSupported()) return;
		this.started = true;
		const container = navigator.serviceWorker;
		container.addEventListener("message", this.onMessage);
		container.startMessages();
		// Vite serves the TypeScript source as a module in development.
		const dev = import.meta.env.DEV;
		container
			.register(dev ? "/remote-stream-sw.ts" : "/remote-stream-sw.js", {
				scope: "/",
				type: dev ? "module" : "classic",
				updateViaCache: "none",
			})
			.catch((err: Error) => {
				console.warn("[Remote] Streaming worker unavailable, tracks will download whole:", err.message);
				this.failed = true;
			});
	}

	/** Resolves true once this page's media requests go through the worker. */
	async ready(timeoutMs = CONTROL_WAIT_MS): Promise<boolean> {
		if (this.failed || !RemoteStreamHost.isSupported()) return false;
		this.start();
		const container = navigator.serviceWorker;
		if (container.controller) return true;
		return await new Promise<boolean>((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				container.removeEventListener("controllerchange", finish);
				resolve(Boolean(container.controller) && !this.failed);
			};
			const timer = setTimeout(finish, timeoutMs);
			container.addEventListener("controllerchange", finish);
			// After a hard reload the worker runs but does not control the page until it claims it.
			container.ready.then((reg) => reg.active?.postMessage({ type: "remote-stream:claim" })).catch(() => {});
		});
	}

	urlFor(slotId: number): string {
		return `/__remote-stream/${slotId}?k=${this.key}`;
	}

	disable() {
		this.failed = true;
	}

	get usable(): boolean {
		return !this.failed && RemoteStreamHost.isSupported();
	}

	private readonly onMessage = (event: MessageEvent) => {
		const msg = event.data as OpenMessage | null;
		if (msg?.type !== "remote-stream:open") return;
		const port = event.ports[0];
		if (!port) return;
		if (msg.key !== this.key) {
			port.postMessage({ type: "reject" });
			port.close();
			return;
		}
		void this.serve(msg, port);
	};

	private async serve(msg: OpenMessage, port: MessagePort) {
		let track;
		try {
			track = await this.media.getTrack(msg.slotId);
		} catch (err) {
			port.postMessage({ type: "error", status: 404, message: (err as Error).message });
			port.close();
			return;
		}

		const size = track.info.size;
		let start: number;
		let end: number;
		if (msg.suffix !== null) {
			start = Math.max(0, size - msg.suffix);
			end = size - 1;
		} else {
			start = msg.start ?? 0;
			end = msg.end === null ? size - 1 : Math.min(msg.end, size - 1);
		}
		if (start >= size || end < start) {
			port.postMessage({ type: "error", status: 416 });
			port.close();
			return;
		}

		port.postMessage({ type: "head", size, mime: track.info.mime, start, end });
		const reader = this.media.openReader(track, start, end);
		let busy = false;
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			reader.close();
			port.onmessage = null;
			port.close();
		};

		port.onmessage = (event: MessageEvent) => {
			const type = (event.data as { type?: string } | null)?.type;
			if (type === "cancel") {
				close();
				return;
			}
			if (type !== "pull" || busy || closed) return;
			busy = true;
			reader
				.next(PULL_CHUNK_BYTES)
				.then((chunk) => {
					busy = false;
					if (closed) return;
					if (!chunk) {
						port.postMessage({ type: "end" });
						close();
						return;
					}
					// `chunk` is a fresh copy, so its whole buffer can be handed over.
					const buffer = chunk.buffer as ArrayBuffer;
					port.postMessage({ type: "chunk", data: buffer }, [buffer]);
				})
				.catch((err: Error) => {
					busy = false;
					if (closed) return;
					port.postMessage({ type: "error", message: err.message });
					close();
				});
		};
	}
}
