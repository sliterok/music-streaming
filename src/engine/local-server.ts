import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LocalHealthPayload, SignalingState, TrayStats } from "../shared/types.ts";
import { clearSavedEngineAuth, loadSavedEngineAuth, runHeadlessPairing } from "./engine-auth.ts";
import { LocalP2PEngine, audioMimeType } from "./local-engine.ts";
import { MasterRelay } from "./master-relay.ts";
import { isOpenableExternalUrl, openWithSystemHandler } from "./open-external.ts";
import { SettingsStore, defaultSettingsPath } from "./settings-store.ts";

const AUTH_NONCE_TTL_MS = 10 * 60 * 1000;
const PENDING_AUTH_TTL_MS = 2 * 60 * 1000;

export type ShellKind = "electrobun" | "standalone";

export interface LocalServerOptions {
	port?: number;
	token?: string;
	vdsUrl?: string;
	shell?: ShellKind;
	/** Where engine preferences (seeding policy) are persisted. `null` keeps them in memory. */
	settingsPath?: string | null;
	deviceName?: string;
	engine?: LocalP2PEngine;
	/** Opens a URL in the system browser or the registered protocol handler. */
	openExternal?: (url: string) => boolean | Promise<boolean>;
	/** Called after the system browser hands an auth result back over the loopback callback. */
	onAuthCallback?: (result: { ok: boolean; error?: string }) => void;
	onMasterStateChange?: (state: SignalingState, error: string | null) => void;
}

export interface LocalServerHandle {
	host: string;
	port: number;
	token: string;
	vdsUrl: string;
	/** URL for the embedded desktop WebView (marks the page as running inside the shell). */
	launchUrl: string;
	/** URL for opening the same session in the system browser. */
	browserUrl: string;
	engine: LocalP2PEngine;
	master: MasterRelay;
	server: http.Server;
	getTrayStats(): TrayStats;
	close(): Promise<void>;
}

export function loadDotEnvIfPresent(filePath = ".env") {
	if (!fs.existsSync(filePath)) return;
	try {
		for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const [key, ...rest] = trimmed.split("=");
			const k = key?.trim();
			if (k && rest.length > 0 && process.env[k] === undefined) {
				process.env[k] = rest.join("=").trim().replace(/^["']|["']$/g, "");
			}
		}
	} catch {}
}

export function resolveVdsUrl(explicitUrl?: string | null): string {
	const raw = explicitUrl || process.env.VDS_URL || process.env.APP_URL || "http://localhost:3000";
	return String(raw).trim().replace(/\/+$/, "");
}

export function buildOriginMatcher(vdsUrl: string, extraOrigins: string[] = []) {
	let primaryOrigin = "http://localhost:3000";
	let parsed: URL | null = null;
	try {
		parsed = new URL(vdsUrl);
		primaryOrigin = parsed.origin;
	} catch {}

	const allowed = new Set([primaryOrigin]);
	if (parsed && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
		const portSuffix = parsed.port ? `:${parsed.port}` : "";
		allowed.add(`${parsed.protocol}//localhost${portSuffix}`);
		allowed.add(`${parsed.protocol}//127.0.0.1${portSuffix}`);
		// Vite dev server for the web UI.
		allowed.add("http://localhost:5173");
		allowed.add("http://127.0.0.1:5173");
	}
	for (const origin of extraOrigins) {
		if (origin.trim()) allowed.add(origin.trim().replace(/\/+$/, ""));
	}

	return {
		primaryOrigin,
		resolveAllowedOrigin(requestOrigin: string | undefined): string | null {
			if (!requestOrigin) return primaryOrigin;
			return allowed.has(requestOrigin) ? requestOrigin : null;
		},
	};
}

function verifyToken(provided: string, expected: string): boolean {
	if (!provided || !expected) return false;
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > maxBytes) {
				reject(new Error("Payload too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (chunks.length === 0) return resolve({});
			try {
				const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
				resolve(typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {});
			} catch {
				reject(new Error("Invalid JSON payload"));
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown) {
	const body = JSON.stringify(payload);
	res.writeHead(statusCode, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
	});
	res.end(body);
}

function escapeHtml(input: string): string {
	return input
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function renderAuthCallbackPage(ok: boolean, message: string): string {
	const title = ok ? "Signed in to Torrent Radio" : "Sign-in did not complete";
	const accent = ok ? "#38bdf8" : "#ef4444";
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #09090c; color: #f4f4f7;
    font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  .card { max-width: 420px; padding: 2rem 2.25rem; border-radius: 18px; background: #15151c;
    border: 1px solid rgba(255,255,255,0.08); text-align: center; box-shadow: 0 20px 60px rgba(0,0,0,0.45); }
  .dot { width: 46px; height: 46px; border-radius: 50%; margin: 0 auto 1rem; display: grid; place-items: center;
    background: ${accent}22; color: ${accent}; font-size: 1.4rem; font-weight: 700; }
  h1 { font-size: 1.15rem; margin: 0 0 0.5rem; }
  p { color: #a1a1b0; font-size: 0.9rem; line-height: 1.55; margin: 0; }
</style></head>
<body><div class="card"><div class="dot">${ok ? "&#10003;" : "!"}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></div>
<script>setTimeout(function () { try { window.close(); } catch (e) {} }, 1500);</script>
</body></html>`;
}

function parseRange(header: string, totalSize: number): { start: number; end: number } | null {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return null;
	const [, rawStart = "", rawEnd = ""] = match;
	if (rawStart === "" && rawEnd === "") return null;
	if (rawStart === "") {
		const suffix = parseInt(rawEnd, 10);
		if (!Number.isFinite(suffix) || suffix <= 0) return null;
		return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
	}
	const start = parseInt(rawStart, 10);
	const end = rawEnd ? Math.min(parseInt(rawEnd, 10), totalSize - 1) : totalSize - 1;
	if (!Number.isFinite(start) || start >= totalSize || end < start) return null;
	return { start, end };
}

/** Starts the token-protected 127.0.0.1 bridge between the web UI and the BitTorrent engine. */
export async function startLocalP2PServer(options: LocalServerOptions = {}): Promise<LocalServerHandle> {
	const host = "127.0.0.1";
	const requestedPort = options.port ?? 0;
	const token = options.token || crypto.randomBytes(24).toString("hex");
	const vdsUrl = resolveVdsUrl(options.vdsUrl);
	const shell: ShellKind = options.shell ?? "standalone";
	const extraOrigins = (process.env.LOCAL_ALLOWED_ORIGINS || "").split(",");
	const originMatcher = buildOriginMatcher(vdsUrl, extraOrigins);
	const settings = new SettingsStore(options.settingsPath === undefined ? defaultSettingsPath() : options.settingsPath);
	const engine = options.engine ?? new LocalP2PEngine({ settings, shell });
	const master = new MasterRelay({
		engine,
		vdsUrl,
		deviceName: options.deviceName,
		onStateChange: options.onMasterStateChange,
	});
	const openExternal = options.openExternal ?? openWithSystemHandler;
	const sockets = new Set<Socket>();

	const authNonces = new Map<string, number>();
	let pendingAuth: { ticket?: string; error?: string; at: number } | null = null;
	let actualPort = requestedPort;

	const pruneNonces = () => {
		const now = Date.now();
		for (const [nonce, expiresAt] of authNonces) if (now > expiresAt) authNonces.delete(nonce);
	};

	const handleAuthCallback = (res: http.ServerResponse, params: URLSearchParams) => {
		pruneNonces();
		const nonce = params.get("nonce") || "";
		const send = (status: number, ok: boolean, message: string) => {
			const html = renderAuthCallbackPage(ok, message);
			res.writeHead(status, {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Length": Buffer.byteLength(html),
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
			});
			res.end(html);
		};

		if (!nonce || !authNonces.has(nonce)) {
			send(400, false, "This sign-in link has expired. Start the GitHub sign-in again from Torrent Radio.");
			return;
		}
		authNonces.delete(nonce);

		const error = params.get("error");
		const ticket = params.get("ticket");
		if (error || !ticket) {
			const message = error || "GitHub did not return a sign-in ticket.";
			pendingAuth = { error: message.slice(0, 300), at: Date.now() };
			options.onAuthCallback?.({ ok: false, error: message });
			send(200, false, `${message} You can close this tab and try again from Torrent Radio.`);
			return;
		}

		pendingAuth = { ticket: ticket.slice(0, 512), at: Date.now() };
		options.onAuthCallback?.({ ok: true });
		send(200, true, "You can close this tab and return to the Torrent Radio app.");
	};

	const server = http.createServer(async (req, res) => {
		const reqOrigin = req.headers.origin;
		const matchedOrigin = originMatcher.resolveAllowedOrigin(reqOrigin);
		res.setHeader("Access-Control-Allow-Origin", matchedOrigin || originMatcher.primaryOrigin);
		res.setHeader("Access-Control-Allow-Private-Network", "true");
		res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
		res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range, X-Local-Token");
		res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
		res.setHeader("Access-Control-Max-Age", "86400");
		res.setHeader("Vary", "Origin");

		if (reqOrigin && !matchedOrigin) {
			sendJson(res, 403, { error: "Origin not permitted" });
			return;
		}
		if (req.method === "OPTIONS") {
			res.writeHead(204);
			res.end();
			return;
		}

		let parsedUrl: URL;
		try {
			parsedUrl = new URL(req.url || "/", `http://${host}`);
		} catch {
			sendJson(res, 400, { error: "Malformed request URL" });
			return;
		}
		const route = parsedUrl.pathname;

		// The system browser lands here after GitHub OAuth; it carries a one-time nonce instead of the token.
		if (req.method === "GET" && route === "/auth/callback") {
			handleAuthCallback(res, parsedUrl.searchParams);
			return;
		}

		const headerToken = req.headers["x-local-token"];
		const providedToken = (Array.isArray(headerToken) ? headerToken[0] : headerToken) || parsedUrl.searchParams.get("token");
		if (!verifyToken(String(providedToken || ""), token)) {
			sendJson(res, 401, { error: "Invalid or missing local bridge token" });
			return;
		}

		try {
			switch (`${req.method} ${route}`) {
				case "GET /health": {
					const payload: LocalHealthPayload = {
						ok: true,
						mode: "local-p2p",
						runtime: typeof Bun !== "undefined" ? "bun" : "node",
						shell,
						allowedOrigin: originMatcher.primaryOrigin,
						webrtcAvailable: master.available,
					};
					sendJson(res, 200, payload);
					return;
				}
				case "GET /status":
					sendJson(res, 200, engine.getStatus());
					return;
				case "GET /current/files":
					sendJson(res, 200, engine.getCurrentFiles());
					return;
				case "POST /candidates": {
					const body = await readJsonBody(req);
					sendJson(
						res,
						200,
						engine.enqueueCandidates(body.releases, {
							replace: Boolean(body.replace),
							shuffleMode: body.shuffleMode,
							loopMode: body.loopMode,
						}),
					);
					return;
				}
				case "POST /modes":
					sendJson(res, 200, engine.setPlaybackModes(await readJsonBody(req)));
					return;
				case "POST /skip":
					sendJson(res, 200, await engine.skip());
					return;
				case "POST /skip-release":
					sendJson(res, 200, await engine.skipRelease());
					return;
				case "POST /player/progress":
					sendJson(res, 200, engine.reportPlayback(await readJsonBody(req)));
					return;
				case "POST /play": {
					const body = await readJsonBody(req);
					sendJson(res, 200, await engine.playReleaseTrack({ release: body.release, filename: body.filename }));
					return;
				}
				case "POST /inspect": {
					const body = await readJsonBody(req);
					sendJson(res, 200, await engine.inspectRelease({ release: body.release }));
					return;
				}
				case "POST /ack":
					engine.ackEvents(await readJsonBody(req));
					sendJson(res, 200, { ok: true });
					return;
				case "POST /player/claim":
					sendJson(res, 200, engine.claimPlayback(await readJsonBody(req)));
					return;
				case "GET /engine/stats":
					sendJson(res, 200, {
						engine: engine.getEngineSummary(),
						seeding: engine.getSeedingStats(),
						master: master.getStatus(),
					});
					return;
				case "POST /engine/seeding":
					sendJson(res, 200, engine.setSeedingConfig(await readJsonBody(req)));
					return;
				case "POST /engine/cache/clear":
					sendJson(res, 200, engine.clearSeedCache());
					return;
				case "POST /engine/cache/remove": {
					const body = await readJsonBody(req);
					sendJson(res, 200, engine.removeCachedTorrent(String(body.infoHash || "")));
					return;
				}
				case "POST /master/session": {
					const body = await readJsonBody(req);
					master.setSession(typeof body.sessionToken === "string" ? body.sessionToken : null);
					sendJson(res, 200, master.getStatus());
					return;
				}
				case "POST /master/kick": {
					const body = await readJsonBody(req);
					master.kick(String(body.peerId || ""));
					sendJson(res, 200, master.getStatus());
					return;
				}
				case "POST /master/reclaim":
					master.reclaim();
					sendJson(res, 200, master.getStatus());
					return;
				case "POST /auth/start": {
					pruneNonces();
					const nonce = crypto.randomBytes(18).toString("hex");
					authNonces.set(nonce, Date.now() + AUTH_NONCE_TTL_MS);
					pendingAuth = null;
					const url = `${vdsUrl}/auth/github?desktop_port=${actualPort}&desktop_nonce=${nonce}`;
					const opened = await openExternal(url);
					sendJson(res, 200, { ok: Boolean(opened), url });
					return;
				}
				case "GET /auth/pending": {
					const result = pendingAuth && Date.now() - pendingAuth.at < PENDING_AUTH_TTL_MS ? pendingAuth : null;
					pendingAuth = null;
					sendJson(res, 200, result ? { ticket: result.ticket ?? null, error: result.error ?? null } : {});
					return;
				}
				case "POST /open-external": {
					const body = await readJsonBody(req);
					if (!isOpenableExternalUrl(body.url)) {
						sendJson(res, 400, { error: "Only http(s) and magnet links can be opened" });
						return;
					}
					sendJson(res, 200, { ok: Boolean(await openExternal(body.url)) });
					return;
				}
				case "GET /cover": {
					const cover = await engine.getCoverArt(
						parsedUrl.searchParams.get("torrentId"),
						parsedUrl.searchParams.get("slotId"),
						parsedUrl.searchParams.get("f"),
					);
					if (!cover) {
						sendJson(res, 404, { error: "No cover art found" });
						return;
					}
					res.writeHead(200, {
						"Content-Type": cover.mime || "image/jpeg",
						"Content-Length": cover.buffer.length,
						"Cache-Control": "private, max-age=3600",
					});
					res.end(cover.buffer);
					return;
				}
				case "GET /stream":
					streamSlot(req, res, parsedUrl.searchParams.get("slotId"));
					return;
				default:
					sendJson(res, 404, { error: "Not found" });
			}
		} catch (err) {
			console.warn(`[Local P2P Route Error] ${req.method} ${route}:`, (err as Error).message);
			if (!res.headersSent) sendJson(res, 500, { error: (err as Error).message });
			else res.end();
		}
	});

	function streamSlot(req: http.IncomingMessage, res: http.ServerResponse, slotId: string | null) {
		const slot = engine.getSlotForStream(slotId);
		if (!slot || slot.torrent.destroyed || slot.file.destroyed) {
			sendJson(res, 503, { error: "Stream not ready" });
			return;
		}

		const file = slot.file;
		const totalSize = file.length;
		const contentType = audioMimeType(file.name);
		const rangeHeader = req.headers.range;
		let stream: ReturnType<typeof file.createReadStream>;

		if (rangeHeader) {
			const range = parseRange(rangeHeader, totalSize);
			if (!range) {
				res.writeHead(416, { "Content-Range": `bytes */${totalSize}` });
				res.end();
				return;
			}
			res.writeHead(206, {
				"Content-Range": `bytes ${range.start}-${range.end}/${totalSize}`,
				"Accept-Ranges": "bytes",
				"Content-Length": range.end - range.start + 1,
				"Content-Type": contentType,
				"Cache-Control": "no-store",
			});
			stream = file.createReadStream({ start: range.start, end: range.end });
		} else {
			res.writeHead(200, {
				"Content-Length": totalSize,
				"Accept-Ranges": "bytes",
				"Content-Type": contentType,
				"Cache-Control": "no-store",
			});
			stream = file.createReadStream();
		}

		stream.on("error", (err: Error) => {
			console.warn("[Local Stream Error]", err.message);
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
		res.on("close", () => {
			try {
				stream.destroy();
			} catch {}
		});
		stream.pipe(res);
	}

	server.on("connection", (socket: Socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(requestedPort, host, () => {
			server.removeListener("error", reject);
			resolve();
		});
	});

	const addr = server.address();
	actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
	const separator = vdsUrl.includes("?") ? "&" : "?";
	const browserUrl = `${vdsUrl}${separator}port=${actualPort}&token=${encodeURIComponent(token)}`;
	const launchUrl = shell === "electrobun" ? `${browserUrl}&shell=1` : browserUrl;

	let closed = false;
	async function close() {
		if (closed) return;
		closed = true;
		await master.destroy();
		for (const socket of sockets) {
			try {
				socket.destroy();
			} catch {}
		}
		sockets.clear();
		await new Promise<void>((resolve) => {
			try {
				server.close(() => resolve());
			} catch {
				resolve();
			}
		});
		await engine.destroy();
	}

	return {
		host,
		port: actualPort,
		token,
		vdsUrl,
		launchUrl,
		browserUrl,
		engine,
		master,
		server,
		getTrayStats: () => ({ ...engine.getTrayStats(), slaves: master.slaveCount() }),
		close,
	};
}

function isEntryPoint(): boolean {
	if (typeof import.meta.main === "boolean") return import.meta.main;
	const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
	return Boolean(invoked) && fileURLToPath(import.meta.url).toLowerCase() === invoked.toLowerCase();
}

interface CliOptions {
	vdsUrlArg?: string;
	pair: boolean;
	unpair: boolean;
	name?: string;
}

function parseCliArgs(argv: string[]): CliOptions {
	const out: CliOptions = { pair: false, unpair: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (arg === "--pair" || arg === "--link" || arg === "--headless") {
			out.pair = true;
		} else if (arg === "--unpair") {
			out.unpair = true;
		} else if (arg === "--name" && argv[i + 1]) {
			out.name = argv[++i];
		} else if (arg.startsWith("--name=")) {
			out.name = arg.slice("--name=".length);
		} else if (!arg.startsWith("-") && !out.vdsUrlArg) {
			out.vdsUrlArg = arg;
		}
	}
	return out;
}

if (isEntryPoint()) {
	loadDotEnvIfPresent();
	const cli = parseCliArgs(process.argv.slice(2));
	const vdsUrl = resolveVdsUrl(cli.vdsUrlArg);

	if (cli.unpair) {
		const removed = clearSavedEngineAuth();
		console.log(removed ? "[Local P2P Streamer] Removed saved paired engine token." : "[Local P2P Streamer] No saved paired engine token found.");
		process.exit(0);
	}

	const port = process.env.LOCAL_PORT ? parseInt(process.env.LOCAL_PORT, 10) : 0;

	(async () => {
		let paired = loadSavedEngineAuth(vdsUrl);
		const envToken = process.env.ENGINE_TOKEN?.trim() || "";
		const deviceName = cli.name?.trim() || paired?.deviceName || `${os.hostname()} (${process.platform})`;

		if (cli.pair) {
			paired = await runHeadlessPairing({
				vdsUrl,
				deviceName,
				onPrompt: (started) => {
					console.log("\n============================================================");
					console.log("  Pair this headless Torrent Radio engine with your account");
					console.log("============================================================");
					console.log(`  Open this URL on your phone or laptop:\n    ${started.pairUrl}`);
					console.log(`  Pairing code: ${started.code}`);
					console.log("  Waiting for approval (expires in 10 minutes)...\n");
				},
			});
			console.log(`[Local P2P Streamer] Paired with @${paired.userName || "GitHub"} as "${paired.deviceName}".`);
		}

		const activeToken = envToken || paired?.token || null;
		const instance = await startLocalP2PServer({
			port,
			vdsUrl,
			deviceName: paired?.deviceName || deviceName,
			onMasterStateChange: (state, error) => {
				if (state === "online") {
					console.log(`[Headless Master] Online on ${vdsUrl} — ready for remote devices.`);
				} else if (error) {
					console.warn(`[Headless Master] ${state}: ${error}`);
				}
			},
		});

		const runtimeName = typeof Bun !== "undefined" ? `Bun ${Bun.version}` : `Node ${process.version}`;
		console.log(`[Local P2P Streamer] Running under ${runtimeName}`);
		console.log(`[Local P2P Streamer] Listening on http://${instance.host}:${instance.port}`);
		console.log(`[Local P2P Streamer] Allowed VDS Origin: ${instance.vdsUrl}`);

		if (activeToken) {
			instance.master.setSession(activeToken);
		} else {
			console.log(`[Local P2P Streamer] Open in browser to use the local bridge:\n  ${instance.browserUrl}`);
			console.log(`[Local P2P Streamer] Running headless? Link your GitHub account with:\n  pnpm start:local ${vdsUrl} --pair`);
		}

		const shutdown = async () => {
			console.log("\n[Local P2P Streamer] Shutting down...");
			await instance.close();
			process.exit(0);
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
	})().catch((err) => {
		console.error("[Local P2P Streamer Fatal]", err instanceof Error ? err.message : err);
		process.exit(1);
	});
}
