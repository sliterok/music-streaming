import crypto from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { describeDevice } from "../shared/rtc-protocol.ts";
import type {
	IceServerEntry,
	IceServersPayload,
	PairedEngineInfo,
	PairingInfoPayload,
	PairingPollPayload,
	PairingStartPayload,
	SignalClientRole,
	SignalMessage,
	SignalSlaveSummary,
	UserProfile,
} from "../shared/types.ts";
import { statements } from "./db.ts";

const FALLBACK_SECRET = crypto.randomBytes(32).toString("hex");
const MAX_SLAVES_PER_ROOM = 8;
const MAX_SIGNAL_MESSAGE_BYTES = 64 * 1024;
export const CLOSE_REPLACED = 4000;
const CLOSE_KICKED = 4001;
export const CLOSE_REVOKED = 4002;
export const ENGINE_TOKEN_PREFIX = "tre_";
const PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 100;
const ENGINE_TOUCH_INTERVAL_MS = 60_000;
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function getSigningSecret(): string {
	return process.env.SESSION_SECRET || process.env.GITHUB_CLIENT_SECRET || FALLBACK_SECRET;
}

function base64UrlEncode(buf: Buffer | string): string {
	const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
	return b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str: string): Buffer {
	const padded = str.replace(/-/g, "+").replace(/_/g, "/");
	const padLen = (4 - (padded.length % 4)) % 4;
	return Buffer.from(padded + "=".repeat(padLen), "base64");
}

function hmacSign(data: string): string {
	return base64UrlEncode(crypto.createHmac("sha256", getSigningSecret()).update(data).digest());
}

function safeCompareStrings(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function signUserSessionToken(userId: number, ttlMs = 30 * 24 * 60 * 60 * 1000): string {
	const payload = base64UrlEncode(JSON.stringify({ uid: userId, exp: Date.now() + ttlMs }));
	return `${payload}.${hmacSign(payload)}`;
}

export function verifyUserSessionToken(token: string | null | undefined): number | null {
	if (!token || typeof token !== "string") return null;
	const parts = token.split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	if (!safeCompareStrings(hmacSign(parts[0]), parts[1])) return null;
	try {
		const decoded = JSON.parse(base64UrlDecode(parts[0]).toString("utf8")) as { uid?: number; exp?: number };
		if (!decoded.uid || !decoded.exp || Date.now() > decoded.exp) return null;
		return Number(decoded.uid);
	} catch {
		return null;
	}
}

export interface OAuthStatePayload {
	nonce: string;
	desktopPort: number | null;
	desktopNonce: string | null;
	exp: number;
}

export function signOAuthState(input: { desktopPort?: number | null; desktopNonce?: string | null }): string {
	const payloadObj: OAuthStatePayload = {
		nonce: crypto.randomBytes(12).toString("hex"),
		desktopPort: input.desktopPort ?? null,
		desktopNonce: input.desktopNonce ?? null,
		exp: Date.now() + 10 * 60 * 1000,
	};
	const encoded = base64UrlEncode(JSON.stringify(payloadObj));
	return `${encoded}.${hmacSign(encoded)}`;
}

export function verifyOAuthState(raw: string | null | undefined): OAuthStatePayload | null {
	if (!raw || typeof raw !== "string") return null;
	const parts = raw.split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	if (!safeCompareStrings(hmacSign(parts[0]), parts[1])) return null;
	try {
		const parsed = JSON.parse(base64UrlDecode(parts[0]).toString("utf8")) as OAuthStatePayload;
		if (!parsed.exp || Date.now() > parsed.exp) return null;
		return parsed;
	} catch {
		return null;
	}
}

const pendingOneTimeTickets = new Map<string, { userId: number; expiresAt: number }>();

export function createOneTimeAuthTicket(userId: number, ttlMs = 90_000): string {
	const now = Date.now();
	for (const [k, v] of pendingOneTimeTickets) {
		if (now > v.expiresAt) pendingOneTimeTickets.delete(k);
	}
	const ticketId = crypto.randomBytes(24).toString("hex");
	pendingOneTimeTickets.set(ticketId, { userId, expiresAt: now + ttlMs });
	return `${ticketId}.${hmacSign(ticketId)}`;
}

export function consumeOneTimeAuthTicket(rawTicket: string | null | undefined): number | null {
	if (!rawTicket || typeof rawTicket !== "string") return null;
	const parts = rawTicket.split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	if (!safeCompareStrings(hmacSign(parts[0]), parts[1])) return null;
	const record = pendingOneTimeTickets.get(parts[0]);
	pendingOneTimeTickets.delete(parts[0]);
	if (!record || Date.now() > record.expiresAt) return null;
	return record.userId;
}

// ==================== Paired headless engine tokens & pairing codes ====================

function hashEngineToken(rawToken: string): string {
	return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function isEngineToken(rawToken: string | null | undefined): rawToken is string {
	return typeof rawToken === "string" && rawToken.startsWith(ENGINE_TOKEN_PREFIX) && rawToken.length >= 24;
}

export function mintEngineToken(
	userId: number,
	name: string,
): { id: number; name: string; token: string; created_at: number } {
	const token = `${ENGINE_TOKEN_PREFIX}${base64UrlEncode(crypto.randomBytes(32))}`;
	const row = statements.createEngineToken(userId, name, hashEngineToken(token));
	return { id: row.id, name: row.name, token, created_at: row.created_at };
}

export function verifyEngineToken(rawToken: string | null | undefined): { userId: number; tokenId: number } | null {
	if (!isEngineToken(rawToken)) return null;
	const row = statements.findActiveEngineToken(hashEngineToken(rawToken));
	if (!row) return null;
	const user = statements.getUser(row.user_id);
	if (!user || user.oauth_provider !== "github") return null;
	const now = Date.now();
	if (!row.last_used_at || now - row.last_used_at >= ENGINE_TOUCH_INTERVAL_MS) {
		try {
			statements.touchEngineToken(row.id, now);
		} catch {}
	}
	return { userId: user.id, tokenId: row.id };
}

export function verifyAuthToken(rawToken: string | null | undefined): { userId: number; tokenId: number | null } | null {
	const sessionUserId = verifyUserSessionToken(rawToken);
	if (sessionUserId) return { userId: sessionUserId, tokenId: null };
	return verifyEngineToken(rawToken);
}

interface PairingRecord {
	code: string;
	pollSecret: string;
	deviceName: string;
	status: "pending" | "approved" | "denied";
	expiresAt: number;
	engineToken?: string;
	engineId?: number;
	approvedName?: string;
	userName?: string;
}

const pendingPairings = new Map<string, PairingRecord>();

function prunePairings(now = Date.now()) {
	for (const [code, rec] of pendingPairings) {
		if (now > rec.expiresAt) pendingPairings.delete(code);
	}
	while (pendingPairings.size >= MAX_PENDING_PAIRINGS) {
		const oldest = pendingPairings.keys().next().value;
		if (!oldest) break;
		pendingPairings.delete(oldest);
	}
}

export function normalizePairingCode(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
	if (clean.length !== 8) return null;
	return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

function generatePairingCode(): string {
	const bytes = crypto.randomBytes(8);
	let chars = "";
	for (let i = 0; i < 8; i++) {
		chars += PAIRING_ALPHABET[(bytes[i] ?? 0) % PAIRING_ALPHABET.length];
	}
	return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function startPairing(deviceName: string, baseUrl: string): PairingStartPayload {
	prunePairings();
	let code = generatePairingCode();
	while (pendingPairings.has(code)) code = generatePairingCode();
	const pollSecret = crypto.randomBytes(24).toString("hex");
	const cleanDevice = deviceName.trim().slice(0, 80) || "Headless Engine";
	const expiresAt = Date.now() + PAIRING_TTL_MS;
	pendingPairings.set(code, { code, pollSecret, deviceName: cleanDevice, status: "pending", expiresAt });
	const cleanBase = baseUrl.replace(/\/+$/, "");
	return { code, pollSecret, pairUrl: `${cleanBase}/?pair=${encodeURIComponent(code)}`, expiresAt };
}

export function getPairingInfo(rawCode: unknown): PairingInfoPayload | null {
	const code = normalizePairingCode(rawCode);
	if (!code) return null;
	const rec = pendingPairings.get(code);
	if (!rec) return null;
	if (Date.now() > rec.expiresAt) {
		pendingPairings.delete(code);
		return { code, deviceName: rec.deviceName, status: "expired", expiresAt: rec.expiresAt };
	}
	return { code: rec.code, deviceName: rec.deviceName, status: rec.status, expiresAt: rec.expiresAt };
}

export function approvePairing(
	rawCode: unknown,
	user: UserProfile,
	nameOverride?: string,
): { engine: PairedEngineInfo } | { error: string; status: number } {
	const code = normalizePairingCode(rawCode);
	if (!code) return { error: "Invalid pairing code", status: 400 };
	const rec = pendingPairings.get(code);
	if (!rec || Date.now() > rec.expiresAt) {
		if (rec) pendingPairings.delete(code);
		return { error: "Pairing code expired or not found", status: 404 };
	}
	if (rec.status !== "pending") {
		return { error: "Pairing code was already used", status: 409 };
	}
	const label = (typeof nameOverride === "string" && nameOverride.trim() ? nameOverride.trim() : rec.deviceName).slice(0, 80);
	const minted = mintEngineToken(user.id, label);
	rec.status = "approved";
	rec.engineToken = minted.token;
	rec.engineId = minted.id;
	rec.approvedName = minted.name;
	rec.userName = user.display_name || user.email || "GitHub user";
	return {
		engine: { id: minted.id, name: minted.name, created_at: minted.created_at, last_used_at: null, online: false },
	};
}

export function denyPairing(rawCode: unknown): boolean {
	const code = normalizePairingCode(rawCode);
	if (!code) return false;
	const rec = pendingPairings.get(code);
	if (!rec || rec.status !== "pending") return false;
	rec.status = "denied";
	return true;
}

export function pollPairing(rawCode: unknown, rawSecret: unknown): PairingPollPayload {
	const code = normalizePairingCode(rawCode);
	const secret = typeof rawSecret === "string" ? rawSecret.trim() : "";
	if (!code || !secret) return { status: "expired" };
	const rec = pendingPairings.get(code);
	if (!rec || Date.now() > rec.expiresAt) {
		if (rec) pendingPairings.delete(code);
		return { status: "expired" };
	}
	if (!safeCompareStrings(rec.pollSecret, secret)) return { status: "expired" };
	if (rec.status === "pending") return { status: "pending", expiresAt: rec.expiresAt };
	if (rec.status === "denied") {
		pendingPairings.delete(code);
		return { status: "denied" };
	}
	const engineToken = rec.engineToken;
	const engineId = rec.engineId;
	const deviceName = rec.approvedName || rec.deviceName;
	const userName = rec.userName || "";
	pendingPairings.delete(code);
	if (!engineToken || !engineId) return { status: "expired" };
	return { status: "approved", engineToken, engineId, deviceName, userName };
}

const turnCache = new Map<number, { iceServers: IceServerEntry[]; expiresAt: number }>();

export function isTurnConfigured(): boolean {
	return Boolean(getTurnKeyId() && getTurnApiToken());
}

function getTurnKeyId(): string {
	return (
		process.env.CF_TURN_KEY_ID ||
		process.env.CF_TURN_TOKEN_ID ||
		process.env.CLOUDFLARE_TURN_KEY_ID ||
		""
	).trim();
}

function getTurnApiToken(): string {
	return (process.env.CF_TURN_API_TOKEN || process.env.CLOUDFLARE_TURN_API_TOKEN || "").trim();
}

/** Free Cloudflare STUN plus short-lived Cloudflare Realtime TURN credentials when configured. */
export async function getIceServersForUser(userId: number): Promise<IceServersPayload> {
	const defaultStun: IceServerEntry[] = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
	const turnKeyId = getTurnKeyId();
	const turnApiToken = getTurnApiToken();
	if (!turnKeyId || !turnApiToken) {
		return { iceServers: defaultStun, turnConfigured: false };
	}

	const cached = turnCache.get(userId);
	if (cached && Date.now() < cached.expiresAt) {
		return { iceServers: cached.iceServers, turnConfigured: true };
	}

	try {
		const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(turnKeyId)}/credentials/generate-ice-servers`;
		const res = await fetch(url, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${turnApiToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ ttl: 86400, customIdentifier: `tr_user_${userId}` }),
		});
		if (res.ok) {
			const data = (await res.json()) as { iceServers?: IceServerEntry[] | IceServerEntry };
			const rawList = Array.isArray(data.iceServers) ? data.iceServers : data.iceServers ? [data.iceServers] : [];
			if (rawList.length > 0) {
				const hasStun = rawList.some((entry) => {
					const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
					return urls.some((s) => String(s).startsWith("stun:"));
				});
				const combined = hasStun ? rawList : [...defaultStun, ...rawList];
				turnCache.set(userId, { iceServers: combined, expiresAt: Date.now() + 10 * 60 * 1000 });
				return { iceServers: combined, turnConfigured: true };
			}
		} else {
			console.warn("[Cloudflare TURN] Non-OK response:", res.status);
		}
	} catch (err) {
		console.warn("[Cloudflare TURN] Failed to generate credentials:", (err as Error).message);
	}

	return { iceServers: defaultStun, turnConfigured: false };
}

export function parseCookieHeader(cookieHeader: string | undefined, name: string): string | null {
	if (!cookieHeader) return null;
	for (const part of cookieHeader.split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() === name) {
			try {
				return decodeURIComponent(part.slice(eq + 1).trim());
			} catch {
				return null;
			}
		}
	}
	return null;
}

interface SlaveConn extends SignalSlaveSummary {
	ws: WebSocket;
}

interface UserSignalRoom {
	userId: number;
	master: { ws: WebSocket; connectedAt: number; runtime?: string; tokenId: number | null } | null;
	slaves: Map<string, SlaveConn>;
}

const rooms = new Map<number, UserSignalRoom>();

function sendWsJson(ws: WebSocket, msg: SignalMessage) {
	if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

export function hasActiveMasterForUser(userId: number): boolean {
	const room = rooms.get(userId);
	return Boolean(room?.master && room.master.ws.readyState === WebSocket.OPEN);
}

export function getActiveMasterTokenId(userId: number): number | null {
	const room = rooms.get(userId);
	if (!room?.master || room.master.ws.readyState !== WebSocket.OPEN) return null;
	return room.master.tokenId;
}

export function disconnectMasterByTokenId(userId: number, tokenId: number): boolean {
	const room = rooms.get(userId);
	if (!room?.master || room.master.tokenId !== tokenId) return false;
	try {
		room.master.ws.close(CLOSE_REVOKED, "Paired engine token was revoked");
	} catch {}
	return true;
}

/**
 * Only a valid signed session token or paired engine token for a GitHub account
 * may join a room, so a spoofed `radio_user_id` cookie can never reach a master.
 */
export function resolveSignalAuth(req: IncomingMessage, parsedUrl: URL): { userId: number; tokenId: number | null } | null {
	const authHeader = req.headers.authorization;
	const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
	const auth =
		verifyAuthToken(bearerToken) ||
		verifyAuthToken(parsedUrl.searchParams.get("auth_token")) ||
		verifyAuthToken(parseCookieHeader(req.headers.cookie, "radio_auth_token"));
	if (!auth) return null;
	const user = statements.getUser(auth.userId);
	return user && user.oauth_provider === "github" ? { userId: user.id, tokenId: auth.tokenId } : null;
}

export function resolveSignalUser(req: IncomingMessage, parsedUrl: URL): number | null {
	return resolveSignalAuth(req, parsedUrl)?.userId ?? null;
}

function rejectUpgrade(socket: Duplex, status: string) {
	try {
		socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	} catch {}
	socket.destroy();
}

function parseSignal(raw: unknown): SignalMessage | null {
	try {
		const parsed = JSON.parse(String(raw)) as SignalMessage;
		return parsed && typeof parsed === "object" && typeof parsed.type === "string" ? parsed : null;
	} catch {
		return null;
	}
}

function slaveSummaries(room: UserSignalRoom): SignalSlaveSummary[] {
	return Array.from(room.slaves.values()).map(({ peerId, userAgent, deviceName, connectedAt }) => ({
		peerId,
		userAgent,
		deviceName,
		connectedAt,
	}));
}

function attachMaster(room: UserSignalRoom, ws: WebSocket, parsedUrl: URL, tokenId: number | null) {
	const userId = room.userId;
	if (room.master && room.master.ws !== ws) {
		try {
			room.master.ws.close(CLOSE_REPLACED, "Replaced by a newer desktop session");
		} catch {}
	}
	const connectedAt = Date.now();
	const runtime = (parsedUrl.searchParams.get("runtime") || "bun").slice(0, 32);
	room.master = { ws, connectedAt, runtime, tokenId };

	sendWsJson(ws, { type: "room-state", masterOnline: true, masterInfo: { connectedAt, runtime }, slaves: slaveSummaries(room) });
	for (const slave of room.slaves.values()) {
		sendWsJson(slave.ws, { type: "room-state", masterOnline: true, masterInfo: { connectedAt, runtime }, selfPeerId: slave.peerId });
	}

	ws.on("message", (rawData) => {
		const activeRoom = rooms.get(userId);
		if (!activeRoom || activeRoom.master?.ws !== ws) return;
		const msg = parseSignal(rawData);
		if (!msg) return;

		if (msg.type === "rtc-offer" || msg.type === "rtc-answer" || msg.type === "rtc-candidate") {
			if (!msg.targetPeerId) return;
			const target = activeRoom.slaves.get(msg.targetPeerId);
			if (target) sendWsJson(target.ws, { ...msg, fromPeerId: "master", targetPeerId: undefined });
		} else if (msg.type === "kick-slave") {
			const target = activeRoom.slaves.get(msg.targetPeerId);
			if (target) {
				sendWsJson(target.ws, { type: "kicked", reason: "Disconnected by the desktop app" });
				try {
					target.ws.close(CLOSE_KICKED, "Disconnected by Master");
				} catch {}
				activeRoom.slaves.delete(msg.targetPeerId);
			}
		}
	});

	ws.on("close", () => {
		const activeRoom = rooms.get(userId);
		if (!activeRoom) return;
		if (activeRoom.master?.ws === ws) {
			activeRoom.master = null;
			for (const slave of activeRoom.slaves.values()) {
				sendWsJson(slave.ws, { type: "room-state", masterOnline: false, selfPeerId: slave.peerId });
			}
		}
		if (!activeRoom.master && activeRoom.slaves.size === 0) rooms.delete(userId);
	});
}

function attachSlave(room: UserSignalRoom, ws: WebSocket, req: IncomingMessage, parsedUrl: URL) {
	const userId = room.userId;
	if (room.slaves.size >= MAX_SLAVES_PER_ROOM) {
		ws.close(1013, "Too many devices connected to this account");
		return;
	}

	const ua = String(req.headers["user-agent"] || "").slice(0, 240);
	const customDevice = parsedUrl.searchParams.get("device")?.trim().slice(0, 64);
	const peerId = `slave_${crypto.randomBytes(6).toString("hex")}`;
	const slave: SlaveConn = {
		peerId,
		ws,
		userAgent: ua,
		deviceName: customDevice || describeDevice(ua),
		connectedAt: Date.now(),
	};
	room.slaves.set(peerId, slave);

	sendWsJson(ws, {
		type: "room-state",
		masterOnline: Boolean(room.master && room.master.ws.readyState === WebSocket.OPEN),
		masterInfo: room.master ? { connectedAt: room.master.connectedAt, runtime: room.master.runtime } : null,
		selfPeerId: peerId,
	});
	if (room.master) {
		sendWsJson(room.master.ws, {
			type: "slave-joined",
			peerId,
			userAgent: slave.userAgent,
			deviceName: slave.deviceName,
			connectedAt: slave.connectedAt,
		});
	}

	ws.on("message", (rawData) => {
		const activeRoom = rooms.get(userId);
		if (!activeRoom?.master || activeRoom.slaves.get(peerId)?.ws !== ws) return;
		const msg = parseSignal(rawData);
		if (!msg) return;
		if (msg.type === "rtc-offer" || msg.type === "rtc-answer" || msg.type === "rtc-candidate") {
			sendWsJson(activeRoom.master.ws, { ...msg, fromPeerId: peerId, targetPeerId: undefined });
		}
	});

	ws.on("close", () => {
		const activeRoom = rooms.get(userId);
		if (!activeRoom) return;
		if (activeRoom.slaves.get(peerId)?.ws === ws) {
			activeRoom.slaves.delete(peerId);
			if (activeRoom.master) sendWsJson(activeRoom.master.ws, { type: "slave-left", peerId });
		}
		if (!activeRoom.master && activeRoom.slaves.size === 0) rooms.delete(userId);
	});
}

export function attachSignalingServer(httpServer: HttpServer) {
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SIGNAL_MESSAGE_BYTES });

	httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(req.url || "/", "http://localhost");
		} catch {
			socket.destroy();
			return;
		}
		if (parsedUrl.pathname !== "/api/signal") {
			socket.destroy();
			return;
		}

		const auth = resolveSignalAuth(req, parsedUrl);
		if (!auth) {
			rejectUpgrade(socket, "401 Unauthorized");
			return;
		}

		wss.handleUpgrade(req, socket, head, (ws) => {
			const role: SignalClientRole = parsedUrl.searchParams.get("role") === "master" ? "master" : "slave";
			let room = rooms.get(auth.userId);
			if (!room) {
				room = { userId: auth.userId, master: null, slaves: new Map() };
				rooms.set(auth.userId, room);
			}

			const tracked = ws as WebSocket & { isAlive?: boolean };
			tracked.isAlive = true;
			ws.on("pong", () => {
				tracked.isAlive = true;
			});
			ws.on("error", (err) => console.warn("[Signal] Socket error:", err.message));

			if (role === "master") attachMaster(room, ws, parsedUrl, auth.tokenId);
			else attachSlave(room, ws, req, parsedUrl);
		});
	});

	// 25s heartbeat keeps sockets alive behind Cloudflare and reaps dead clients.
	const heartbeatInterval = setInterval(() => {
		for (const client of wss.clients) {
			const c = client as WebSocket & { isAlive?: boolean };
			if (c.isAlive === false) {
				try {
					c.terminate();
				} catch {}
				continue;
			}
			c.isAlive = false;
			try {
				c.ping();
			} catch {}
		}
	}, 25_000);
	heartbeatInterval.unref?.();
	httpServer.on("close", () => clearInterval(heartbeatInterval));

	return wss;
}
