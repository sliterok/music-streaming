/**
 * Service worker that lets the <audio> element stream a track the page
 * receives from the desktop over WebRTC.
 *
 * A request for `/__remote-stream/<slotId>?k=<pageKey>` is answered with an
 * ordinary (ranged) HTTP response whose body the page feeds through a
 * MessagePort, pull by pull. The element then buffers, seeks and decodes the
 * track like any file, in any format the browser plays, and stops pulling when
 * it has enough, which in turn stops the transfer from the desktop.
 *
 * Built as its own entry (`/remote-stream-sw.js`, see vite.config.ts): no imports.
 */

interface ExtendableEventLike extends Event {
	waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
	readonly request: Request;
	readonly clientId: string;
	respondWith(response: Response | Promise<Response>): void;
}

interface WindowClientLike {
	readonly id: string;
	postMessage(message: unknown, transfer: Transferable[]): void;
}

interface ServiceWorkerScopeLike {
	readonly location: Location;
	readonly clients: {
		get(id: string): Promise<WindowClientLike | undefined>;
		matchAll(options: { type: "window"; includeUncontrolled?: boolean }): Promise<WindowClientLike[]>;
		claim(): Promise<void>;
	};
	skipWaiting(): Promise<void>;
	addEventListener(type: "install" | "activate", listener: (event: ExtendableEventLike) => void): void;
	addEventListener(type: "fetch", listener: (event: FetchEventLike) => void): void;
	addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

const sw = self as unknown as ServiceWorkerScopeLike;

const PATH_PREFIX = "/__remote-stream/";
/** How long the page may take to look the track up on the desktop. */
const OPEN_TIMEOUT_MS = 45_000;

interface OpenRequest {
	type: "remote-stream:open";
	slotId: number;
	key: string;
	start: number | null;
	end: number | null;
	suffix: number | null;
}

type OpenResult =
	| { kind: "open"; port: MessagePort; size: number; mime: string; start: number; end: number }
	| { kind: "reject" }
	| { kind: "error"; status: number };

sw.addEventListener("install", (event) => {
	event.waitUntil(sw.skipWaiting());
});

sw.addEventListener("activate", (event) => {
	event.waitUntil(sw.clients.claim());
});

// A hard reload bypasses the worker; the page asks to be taken over again.
sw.addEventListener("message", (event) => {
	if ((event.data as { type?: string } | null)?.type === "remote-stream:claim") void sw.clients.claim();
});

sw.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== sw.location.origin || !url.pathname.startsWith(PATH_PREFIX)) return;
	event.respondWith(serve(event, url));
});

function parseRange(header: string | null): { start: number | null; end: number | null; suffix: number | null } | "invalid" | null {
	if (!header) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return "invalid";
	const [, rawStart = "", rawEnd = ""] = match;
	if (!rawStart && !rawEnd) return "invalid";
	if (!rawStart) return { start: null, end: null, suffix: Number(rawEnd) };
	return { start: Number(rawStart), end: rawEnd ? Number(rawEnd) : null, suffix: null };
}

async function serve(event: FetchEventLike, url: URL): Promise<Response> {
	const slotId = Number(url.pathname.slice(PATH_PREFIX.length).split("/")[0]);
	if (!Number.isInteger(slotId) || slotId <= 0) return new Response(null, { status: 404 });
	const range = parseRange(event.request.headers.get("range"));
	if (range === "invalid") return new Response(null, { status: 416 });

	const request: OpenRequest = {
		type: "remote-stream:open",
		slotId,
		key: url.searchParams.get("k") || "",
		start: range?.start ?? null,
		end: range?.end ?? null,
		suffix: range?.suffix ?? null,
	};

	// The requesting page owns the WebRTC link; other tabs only answer if the key is theirs.
	const tried = new Set<string>();
	const own = event.clientId ? await sw.clients.get(event.clientId) : undefined;
	const candidates = own ? [own] : [];
	for (const client of await sw.clients.matchAll({ type: "window" })) {
		if (!own || client.id !== own.id) candidates.push(client);
	}
	for (const client of candidates) {
		if (tried.has(client.id)) continue;
		tried.add(client.id);
		const opened = await openOn(client, request);
		if (opened.kind === "reject") continue;
		if (opened.kind === "error") return new Response(null, { status: opened.status });
		return respond(opened, range !== null);
	}
	return new Response(null, { status: 503 });
}

function openOn(client: WindowClientLike, request: OpenRequest): Promise<OpenResult> {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		const port = channel.port1;
		const timer = setTimeout(() => {
			port.close();
			resolve({ kind: "error", status: 504 });
		}, OPEN_TIMEOUT_MS);
		port.onmessage = (event: MessageEvent) => {
			clearTimeout(timer);
			const msg = event.data as { type?: string; size?: number; mime?: string; start?: number; end?: number; status?: number };
			if (msg?.type === "head" && typeof msg.size === "number") {
				port.onmessage = null;
				resolve({
					kind: "open",
					port,
					size: msg.size,
					mime: msg.mime || "audio/mpeg",
					start: msg.start ?? 0,
					end: msg.end ?? msg.size - 1,
				});
			} else if (msg?.type === "reject") {
				port.close();
				resolve({ kind: "reject" });
			} else {
				port.close();
				resolve({ kind: "error", status: msg?.status || 502 });
			}
		};
		client.postMessage(request, [channel.port2]);
	});
}

function respond(opened: Extract<OpenResult, { kind: "open" }>, ranged: boolean): Response {
	const { port, size, mime, start, end } = opened;
	let pending: ((msg: { type?: string; data?: ArrayBuffer; message?: string }) => void) | null = null;
	port.onmessage = (event: MessageEvent) => {
		const deliver = pending;
		pending = null;
		deliver?.(event.data as { type?: string; data?: ArrayBuffer; message?: string });
	};

	// Pull-driven: the element's reads are the only thing that moves bytes.
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				return new Promise<void>((resolve) => {
					pending = (msg) => {
						if (msg?.type === "chunk" && msg.data) {
							controller.enqueue(new Uint8Array(msg.data));
						} else if (msg?.type === "end") {
							controller.close();
							port.close();
						} else {
							controller.error(new Error(msg?.message || "Remote stream failed"));
							port.close();
						}
						resolve();
					};
					port.postMessage({ type: "pull" });
				});
			},
			cancel() {
				pending = null;
				port.postMessage({ type: "cancel" });
				port.close();
			},
		},
		{ highWaterMark: 0 },
	);

	const headers: Record<string, string> = {
		"Content-Type": mime,
		"Content-Length": String(end - start + 1),
		"Accept-Ranges": "bytes",
		"Cache-Control": "no-store",
	};
	if (ranged) {
		headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
		return new Response(body, { status: 206, headers });
	}
	return new Response(body, { status: 200, headers });
}
