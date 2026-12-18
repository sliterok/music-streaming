import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { normalizeStationFilter, type StationFilter } from "../shared/station-filter.ts";
import type {
	ActiveFilterState,
	AudioFileEntry,
	AuthConfigPayload,
	PublicAppConfig,
	UserProfile,
} from "../shared/types.ts";
import { CatalogInputError, stationFromInput, statements, type FilterInput } from "./db.ts";
import {
	approvePairing,
	attachSignalingServer,
	consumeOneTimeAuthTicket,
	createOneTimeAuthTicket,
	denyPairing,
	disconnectMasterByTokenId,
	getActiveMasterTokenId,
	getIceServersForUser,
	getPairingInfo,
	hasActiveMasterForUser,
	isTurnConfigured,
	parseCookieHeader,
	pollPairing,
	signOAuthState,
	signUserSessionToken,
	startPairing,
	verifyAuthToken,
	verifyOAuthState,
	verifyUserSessionToken,
} from "./signaling.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const ENV_PATH = path.join(PROJECT_ROOT, ".env");

if (fs.existsSync(ENV_PATH)) {
	try {
		for (const line of fs.readFileSync(ENV_PATH, "utf8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const [key, ...rest] = trimmed.split("=");
			const k = key?.trim();
			if (k && rest.length > 0 && process.env[k] === undefined) {
				process.env[k] = rest.join("=").trim().replace(/^["']|["']$/g, "");
			}
		}
	} catch (err) {
		console.warn("Could not read .env file:", (err as Error).message);
	}
}

let GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";
let GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || "";
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;
const GUEST_MAX_AGE_SEC = 365 * 24 * 60 * 60;

declare global {
	namespace Express {
		interface Request {
			userId: number;
		}
	}
}

function isOAuthConfigured(): boolean {
	return Boolean(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET);
}

/** The demo profile is shared by everyone who uses it, so it stays off on configured servers. */
function isDevLoginEnabled(): boolean {
	if (process.env.ENABLE_DEV_LOGIN === "1") return true;
	if (process.env.ENABLE_DEV_LOGIN === "0") return false;
	return !isOAuthConfigured();
}

/** OAuth credentials can be entered from the UI only until they are configured. */
function isOAuthSetupAllowed(): boolean {
	return !isOAuthConfigured() || process.env.ALLOW_OAUTH_SETUP_UI === "1";
}

function isGuest(user: UserProfile | undefined | null): boolean {
	return user?.oauth_provider === "guest";
}

export const app = express();

app.set("trust proxy", true);
app.use(express.json({ limit: "1mb" }));
app.use(
	express.static(PUBLIC_DIR, {
		setHeaders(res, filePath) {
			if (filePath.includes(`${path.sep}assets${path.sep}`)) {
				res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
			} else if (filePath.endsWith(".webmanifest")) {
				res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
				res.setHeader("Cache-Control", "no-cache");
			} else if (filePath.endsWith("remote-stream-sw.js")) {
				res.setHeader("Cache-Control", "no-cache");
				res.setHeader("Service-Worker-Allowed", "/");
			} else if (filePath.endsWith(".html")) {
				res.setHeader("Cache-Control", "no-cache");
			}
		},
	}),
);

function getAppBaseUrl(req: Request): string {
	const envUrl = process.env.VDS_URL || process.env.APP_URL || "";
	if (envUrl.trim()) return envUrl.trim().replace(/\/+$/, "");
	const protoHeader = req.headers["x-forwarded-proto"];
	const proto = (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader) || req.protocol || "http";
	const hostHeader = req.headers["x-forwarded-host"];
	const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader) || req.get("host") || "localhost:3000";
	return `${proto}://${host}`;
}

function getDesktopReleaseUrl(): string {
	return (
		process.env.DESKTOP_RELEASE_URL ||
		process.env.GITHUB_RELEASE_URL ||
		"https://github.com/sliterok/music-streaming/releases/latest"
	);
}

function getCookie(req: Request, name: string): string | null {
	return parseCookieHeader(req.headers.cookie, name);
}

function setGuestCookie(res: Response, userId: number) {
	res.setHeader("Set-Cookie", [
		`radio_user_id=${userId}; Path=/; Max-Age=${GUEST_MAX_AGE_SEC}; SameSite=Lax`,
		"radio_auth_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
	]);
}

function setAuthCookies(req: Request, res: Response, userId: number): string {
	const token = signUserSessionToken(userId, SESSION_MAX_AGE_SEC * 1000);
	const secure = req.secure || getAppBaseUrl(req).startsWith("https://") ? "; Secure" : "";
	res.setHeader("Set-Cookie", [
		`radio_user_id=${userId}; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}; SameSite=Lax${secure}`,
		`radio_auth_token=${token}; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}; HttpOnly; SameSite=Lax${secure}`,
	]);
	return token;
}

/** Moves a guest profile's favorites, history and settings into the signed-in account. */
function migrateGuestInto(fromUserId: number | null | undefined, toUserId: number) {
	if (!fromUserId || fromUserId === toUserId) return;
	if (!isGuest(statements.getUser(fromUserId))) return;
	try {
		statements.migrateUserData(fromUserId, toUserId);
	} catch (err) {
		console.warn("Guest migration error:", (err as Error).message);
	}
}

function getUserStation(userId: number): StationFilter {
	const raw = statements.getUserSettings(userId)?.filter_json;
	if (!raw) return normalizeStationFilter(null);
	try {
		return normalizeStationFilter(typeof raw === "string" ? JSON.parse(raw) : raw);
	} catch {
		return normalizeStationFilter(null);
	}
}

function toActiveFilter(station: StationFilter): ActiveFilterState {
	const flatGenres: string[] = [];
	for (const g of station.groups) {
		for (const item of g.genres) if (!flatGenres.includes(item)) flatGenres.push(item);
	}
	return {
		genreConstructor: { conjunction: station.conjunction, groups: station.groups },
		genres: flatGenres,
		genreMode: station.groups[0]?.operator || "OR",
		yearFrom: station.yearFrom,
		yearTo: station.yearTo,
		station,
	};
}

function getUserActiveFilter(userId: number): ActiveFilterState {
	return toActiveFilter(getUserStation(userId));
}

/** A station sent by a client: the current `{ station }` shape or the legacy genre/era fields. */
function stationFromBody(body: Record<string, unknown>): StationFilter {
	return stationFromInput(body as FilterInput);
}

function sendCatalogError(res: Response, err: unknown, fallbackStatus = 500) {
	const status = err instanceof CatalogInputError ? err.status : fallbackStatus;
	res.status(status).json({ error: (err as Error).message });
}

function parsePresetId(raw: unknown): number | null {
	const id = Number(raw);
	return Number.isInteger(id) && id > 0 ? id : null;
}

function requireGitHubUser(req: Request, res: Response): UserProfile | null {
	const user = statements.getUser(req.userId);
	if (!user || user.oauth_provider !== "github") {
		res.status(401).json({ error: "GitHub authentication required" });
		return null;
	}
	return user;
}

// Identity & CORS middleware. Signed-in accounts are identified only by the
// HMAC session token; bare ids (header/cookie) are accepted for guest profiles.
app.use((req, res, next) => {
	const authHeader = req.headers.authorization;
	const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
	const tokenUserId =
		verifyAuthToken(bearerToken)?.userId || verifyUserSessionToken(getCookie(req, "radio_auth_token"));

	let userId: number | null = null;
	if (tokenUserId && statements.getUser(tokenUserId)) {
		userId = tokenUserId;
	} else {
		const headerUser = req.headers["x-user-id"];
		const claimed =
			(Array.isArray(headerUser) ? headerUser[0] : headerUser) ||
			getCookie(req, "radio_user_id") ||
			(typeof req.query.user_id === "string" ? req.query.user_id : null);
		const claimedId = claimed ? parseInt(String(claimed), 10) : NaN;
		if (Number.isInteger(claimedId) && claimedId > 0) {
			const existing = statements.getUser(claimedId);
			if (existing && existing.oauth_provider !== "github") userId = existing.id;
		}
	}

	if (!userId) {
		userId = statements.createGuestUser().id;
		setGuestCookie(res, userId);
	}
	req.userId = userId;

	res.setHeader("Access-Control-Allow-Origin", "*");
	res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
	res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range, Authorization, x-user-id, x-device-id");
	if (req.method === "OPTIONS") {
		res.sendStatus(200);
		return;
	}
	next();
});

app.get("/api/config", (_req, res) => {
	const payload: PublicAppConfig = {
		mode: "vds",
		torrentTrafficOnVds: false,
		releaseDownloadUrl: getDesktopReleaseUrl(),
		devLoginEnabled: isDevLoginEnabled(),
		oauthConfigured: isOAuthConfigured(),
		turnConfigured: isTurnConfigured(),
	};
	res.json(payload);
});

app.get("/api/stream", (_req, res) => {
	res.status(403).json({
		error: "Audio P2P streaming runs locally in the Torrent Radio desktop app.",
		demoMode: true,
		releaseDownloadUrl: getDesktopReleaseUrl(),
	});
});

app.get("/api/cover", (_req, res) => {
	res.status(404).json({ error: "Cover extraction runs locally in the Torrent Radio desktop app.", demoMode: true });
});

// ==================== GitHub OAuth (web redirect + desktop system-browser loopback) ====================

function parseDesktopHandoff(req: Request): { desktopPort: number | null; desktopNonce: string | null } {
	const rawPort = typeof req.query.desktop_port === "string" ? parseInt(req.query.desktop_port, 10) : NaN;
	const desktopPort = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : null;
	const rawNonce = typeof req.query.desktop_nonce === "string" ? req.query.desktop_nonce : "";
	const desktopNonce = /^[a-f0-9]{16,128}$/i.test(rawNonce) ? rawNonce : null;
	return desktopPort && desktopNonce ? { desktopPort, desktopNonce } : { desktopPort: null, desktopNonce: null };
}

function desktopCallbackUrl(port: number, params: Record<string, string>): string {
	const search = new URLSearchParams(params).toString();
	return `http://127.0.0.1:${port}/auth/callback?${search}`;
}

app.get("/auth/github", (req, res) => {
	const { desktopPort, desktopNonce } = parseDesktopHandoff(req);

	if (!GITHUB_CLIENT_ID) {
		if (desktopPort && desktopNonce) {
			res.redirect(desktopCallbackUrl(desktopPort, { error: "GitHub OAuth is not configured on this server", nonce: desktopNonce }));
			return;
		}
		res.redirect("/?auth_modal=setup");
		return;
	}

	const state = signOAuthState({ desktopPort, desktopNonce });
	const redirectUri = `${getAppBaseUrl(req)}/auth`;
	const authUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(GITHUB_CLIENT_ID)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=user:email&state=${encodeURIComponent(state)}`;
	res.redirect(authUrl);
});

app.get("/auth", async (req, res) => {
	const code = typeof req.query.code === "string" ? req.query.code : null;
	const error = typeof req.query.error === "string" ? req.query.error : null;
	const errorDescription = typeof req.query.error_description === "string" ? req.query.error_description : null;
	const verifiedState = verifyOAuthState(typeof req.query.state === "string" ? req.query.state : null);

	const fail = (msg: string) => {
		if (verifiedState?.desktopPort && verifiedState.desktopNonce) {
			res.redirect(desktopCallbackUrl(verifiedState.desktopPort, { error: msg, nonce: verifiedState.desktopNonce }));
			return;
		}
		res.redirect(`/?auth_error=${encodeURIComponent(msg)}`);
	};

	if (error) return fail(errorDescription || error);
	if (!verifiedState) return fail("Sign-in session expired, please try again");
	if (!code) return fail("missing_code");

	try {
		const redirectUri = `${getAppBaseUrl(req)}/auth`;
		const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({
				client_id: GITHUB_CLIENT_ID,
				client_secret: GITHUB_CLIENT_SECRET,
				code,
				redirect_uri: redirectUri,
			}),
		});
		const tokenData = (await tokenRes.json()) as { access_token?: string; error?: string; error_description?: string };
		if (tokenData.error || !tokenData.access_token) {
			return fail(tokenData.error_description || tokenData.error || "token_exchange_failed");
		}

		const ghHeaders = { Authorization: `Bearer ${tokenData.access_token}`, "User-Agent": "TorrentRadio-App" };
		const ghUser = (await (await fetch("https://api.github.com/user", { headers: ghHeaders })).json()) as {
			id: number | string;
			login: string;
			name?: string;
			email?: string;
			avatar_url?: string;
		};
		if (!ghUser?.id || !ghUser.login) return fail("Could not read GitHub profile");

		let email = ghUser.email || "";
		if (!email) {
			try {
				const emails = (await (await fetch("https://api.github.com/user/emails", { headers: ghHeaders })).json()) as Array<{
					email: string;
					primary?: boolean;
					verified?: boolean;
				}>;
				if (Array.isArray(emails)) {
					const primary = emails.find((e) => e.primary && e.verified) || emails[0];
					if (primary) email = primary.email;
				}
			} catch {}
		}
		if (!email) email = `${ghUser.login}@users.noreply.github.com`;

		const user = statements.findOrCreateGitHubUser({
			githubId: String(ghUser.id),
			email,
			displayName: ghUser.name || ghUser.login,
			avatarUrl: ghUser.avatar_url || null,
		});

		// Desktop flow: hand a one-time ticket to the app's loopback server. The
		// desktop WebView exchanges it, which also migrates the WebView's guest data.
		if (verifiedState.desktopPort && verifiedState.desktopNonce) {
			const ticket = createOneTimeAuthTicket(user.id);
			res.redirect(desktopCallbackUrl(verifiedState.desktopPort, { ticket, nonce: verifiedState.desktopNonce }));
			return;
		}

		migrateGuestInto(parseInt(getCookie(req, "radio_user_id") || "0", 10), user.id);
		setAuthCookies(req, res, user.id);
		res.redirect("/?login_success=1");
	} catch (err) {
		console.error("[GitHub OAuth Error]", err);
		fail((err as Error).message);
	}
});

// The desktop WebView redeems the loopback ticket to get a same-origin session cookie.
app.post("/api/auth/exchange-ticket", (req, res) => {
	const rawTicket = req.body?.ticket;
	const userId = consumeOneTimeAuthTicket(typeof rawTicket === "string" ? rawTicket : null);
	if (!userId) {
		res.status(401).json({ error: "Invalid or expired sign-in ticket" });
		return;
	}
	const user = statements.getUser(userId);
	if (!user) {
		res.status(404).json({ error: "User not found" });
		return;
	}
	migrateGuestInto(req.userId, user.id);
	setAuthCookies(req, res, user.id);
	res.json({ success: true, user });
});

// Short-lived bearer token the local engine uses to join the signaling room as Master.
app.get("/api/auth/session-token", (req, res) => {
	const user = requireGitHubUser(req, res);
	if (!user) return;
	res.json({ userId: user.id, sessionToken: signUserSessionToken(user.id, 7 * 24 * 60 * 60 * 1000) });
});

app.get("/api/rtc/ice-servers", async (req, res) => {
	const user = requireGitHubUser(req, res);
	if (!user) return;
	res.json(await getIceServersForUser(user.id));
});

app.get("/api/auth/config", (req, res) => {
	const payload: AuthConfigPayload = {
		isConfigured: isOAuthConfigured(),
		clientId: GITHUB_CLIENT_ID ? `${GITHUB_CLIENT_ID.slice(0, 8)}...` : null,
		redirectUri: `${getAppBaseUrl(req)}/auth`,
		setupAllowed: isOAuthSetupAllowed(),
		devLoginEnabled: isDevLoginEnabled(),
	};
	res.json(payload);
});

app.post("/api/auth/config", (req, res) => {
	if (!isOAuthSetupAllowed()) {
		res.status(403).json({ error: "GitHub OAuth is already configured on this server" });
		return;
	}
	const { clientId, clientSecret } = (req.body || {}) as { clientId?: unknown; clientSecret?: unknown };
	if (typeof clientId !== "string" || typeof clientSecret !== "string" || !clientId.trim() || !clientSecret.trim()) {
		res.status(400).json({ error: "Client ID and Client Secret are required" });
		return;
	}
	GITHUB_CLIENT_ID = clientId.trim();
	GITHUB_CLIENT_SECRET = clientSecret.trim();

	try {
		const existing = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8").split("\n") : [];
		const kept = existing.filter((line) => !/^\s*GITHUB_CLIENT_(ID|SECRET)\s*=/.test(line) && line.trim());
		kept.push(`GITHUB_CLIENT_ID=${GITHUB_CLIENT_ID}`, `GITHUB_CLIENT_SECRET=${GITHUB_CLIENT_SECRET}`);
		fs.writeFileSync(ENV_PATH, `${kept.join("\n")}\n`, "utf8");
	} catch {}

	res.json({ success: true, isConfigured: isOAuthConfigured() });
});

app.post("/api/auth/dev-login", (req, res) => {
	if (!isDevLoginEnabled()) {
		res.status(403).json({ error: "Demo sign-in is disabled on this server" });
		return;
	}
	const rawName = typeof req.body?.username === "string" ? req.body.username : "octocat";
	const username = rawName.replace(/[^a-z0-9-]/gi, "").slice(0, 39) || "octocat";
	const user = statements.findOrCreateGitHubUser({
		githubId: "583231",
		email: `${username}@github.dev`,
		displayName: username,
		avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4",
	});
	migrateGuestInto(req.userId, user.id);
	setAuthCookies(req, res, user.id);
	res.json({ success: true, user });
});

app.post("/api/auth/logout", (_req, res) => {
	const guest = statements.createGuestUser();
	setGuestCookie(res, guest.id);
	res.json({ success: true, guestId: guest.id });
});

// ==================== Headless engine device pairing & token management ====================

app.post("/api/pair/start", (req, res) => {
	const deviceName = typeof req.body?.deviceName === "string" ? req.body.deviceName : "Headless Engine";
	res.json(startPairing(deviceName, getAppBaseUrl(req)));
});

app.get("/api/pair/poll", (req, res) => {
	const code = typeof req.query.code === "string" ? req.query.code : "";
	const secret = typeof req.query.secret === "string" ? req.query.secret : "";
	res.json(pollPairing(code, secret));
});

app.get("/api/pair/info", (req, res) => {
	const code = typeof req.query.code === "string" ? req.query.code : "";
	const info = getPairingInfo(code);
	if (!info) {
		res.status(404).json({ error: "Pairing code not found or expired" });
		return;
	}
	res.json(info);
});

app.post("/api/pair/approve", (req, res) => {
	const user = requireGitHubUser(req, res);
	if (!user) return;
	const { code, name } = (req.body || {}) as { code?: unknown; name?: unknown };
	const result = approvePairing(code, user, typeof name === "string" ? name : undefined);
	if ("error" in result) {
		res.status(result.status).json({ error: result.error });
		return;
	}
	res.json({ ok: true, engine: result.engine });
});

app.post("/api/pair/deny", (req, res) => {
	const user = requireGitHubUser(req, res);
	if (!user) return;
	denyPairing(req.body?.code);
	res.json({ ok: true });
});

app.get("/api/engines", (req, res) => {
	const user = requireGitHubUser(req, res);
	if (!user) return;
	const activeTokenId = getActiveMasterTokenId(user.id);
	const engines = statements.listEngineTokens(user.id).map((row) => ({
		...row,
		online: activeTokenId !== null && activeTokenId === row.id,
	}));
	res.json({ engines });
});

app.delete("/api/engines/:id", (req, res) => {
	const user = requireGitHubUser(req, res);
	if (!user) return;
	const id = parsePresetId(req.params.id);
	if (!id) {
		res.status(400).json({ error: "Invalid engine id" });
		return;
	}
	const revoked = statements.revokeEngineToken(user.id, id);
	if (!revoked) {
		res.status(404).json({ error: "Engine not found" });
		return;
	}
	disconnectMasterByTokenId(user.id, id);
	res.json({ ok: true });
});

app.get("/api/artwork", (req, res) => {
	const size = Math.min(1024, Math.max(16, parseInt(String(req.query.size || "512"), 10) || 512));
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="${size}" height="${size}">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#09090b" /><stop offset="50%" stop-color="#18181b" /><stop offset="100%" stop-color="#0f172a" />
    </linearGradient>
    <linearGradient id="disc" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#38bdf8" /><stop offset="50%" stop-color="#6366f1" /><stop offset="100%" stop-color="#ec4899" />
    </linearGradient>
    <radialGradient id="groove" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#000000" stop-opacity="0" /><stop offset="70%" stop-color="#000000" stop-opacity="0.3" /><stop offset="100%" stop-color="#000000" stop-opacity="0.8" />
    </radialGradient>
  </defs>
  <rect width="512" height="512" rx="64" fill="url(#bg)" />
  <circle cx="256" cy="256" r="180" fill="#121214" stroke="#27272a" stroke-width="4" />
  <circle cx="256" cy="256" r="180" fill="url(#groove)" />
  <circle cx="256" cy="256" r="150" fill="none" stroke="#27272a" stroke-width="1.5" stroke-dasharray="8 4" opacity="0.6" />
  <circle cx="256" cy="256" r="120" fill="none" stroke="#27272a" stroke-width="1.5" stroke-dasharray="12 6" opacity="0.6" />
  <circle cx="256" cy="256" r="90" fill="none" stroke="#27272a" stroke-width="1.5" opacity="0.6" />
  <circle cx="256" cy="256" r="68" fill="url(#disc)" />
  <circle cx="256" cy="256" r="14" fill="#09090b" stroke="#ffffff" stroke-width="3" />
  <rect x="232" y="240" width="4" height="32" rx="2" fill="#ffffff" />
  <rect x="240" y="232" width="4" height="48" rx="2" fill="#ffffff" />
  <rect x="248" y="224" width="4" height="64" rx="2" fill="#ffffff" />
  <rect x="256" y="220" width="4" height="72" rx="2" fill="#ffffff" />
  <rect x="264" y="228" width="4" height="56" rx="2" fill="#ffffff" />
  <rect x="272" y="236" width="4" height="40" rx="2" fill="#ffffff" />
  <rect x="280" y="244" width="4" height="24" rx="2" fill="#ffffff" />
</svg>`;
	res.setHeader("Content-Type", "image/svg+xml");
	res.setHeader("Cache-Control", "public, max-age=86400");
	res.send(svg);
});

app.get("/api/status", (req, res) => {
	try {
		const settings = statements.getUserSettings(req.userId);
		const currentFilter = getUserActiveFilter(req.userId);
		const user = statements.getUser(req.userId);
		const masterOnline = user?.oauth_provider === "github" ? hasActiveMasterForUser(user.id) : false;

		let previewRelease = settings.last_torrent_id ? statements.getTorrentById.get(settings.last_torrent_id) || null : null;
		if (!previewRelease) {
			previewRelease = statements.pickRandomActiveBatch({ limit: 1, station: currentFilter.station, userId: req.userId })[0] || null;
		}

		const rawLast = settings.last_filename || "";
		const previewPath = rawLast.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^(?:\.\/|\/)+/, "");
		const previewFilename = previewPath ? path.posix.basename(previewPath) : "";
		res.json({
			demoMode: true,
			masterOnline,
			slotId: null,
			dbId: previewRelease?.id ?? null,
			title: previewRelease?.title ?? "Torrent Radio Catalog",
			releaseTitle: previewRelease?.title ?? "—",
			trackTitle: previewFilename || previewRelease?.title || "Select a station or browse releases",
			trackArtist: masterOnline ? "Connecting to your desktop…" : "Desktop App Required for P2P Playback",
			filename: previewFilename,
			filePath: previewPath,
			magnet: previewRelease?.magnet ?? null,
			genre: previewRelease?.genre ?? null,
			year: previewRelease?.year ?? null,
			year_start: previewRelease?.year_start ?? previewRelease?.year ?? null,
			year_end: previewRelease?.year_end ?? previewRelease?.year ?? null,
			peers: 0,
			downloadSpeed: 0,
			progress: 0,
			nextTrackReady: false,
			isReleaseFavorite: previewRelease?.id ? statements.isReleaseFavorite(previewRelease.id, req.userId) : false,
			isTrackFavorite:
				previewRelease?.title && previewFilename
					? statements.isTrackFavorite(previewRelease.title, previewPath, req.userId) ||
						(previewPath !== previewFilename && statements.isTrackFavorite(previewRelease.title, previewFilename, req.userId))
					: false,
			currentFilter,
			volume: settings.volume ?? 0.9,
			playbackPosition: settings.playback_position ?? 0,
			playbackDuration: settings.playback_duration ?? 0,
			playbackState: settings.playback_state || "paused",
			shuffleMode: settings.shuffle_mode || "sequential",
			activeDeviceId: settings.active_device_id || null,
			loopMode: settings.loop_mode || "off",
			coverUrl: null,
		});
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

const EXPLICIT_FILTER_KEYS = ["station", "genreConstructor", "groups", "genres", "genre", "yearFrom", "yearTo", "year"];

app.post("/api/catalog/pick", (req, res) => {
	try {
		const body = (req.body || {}) as Record<string, unknown>;
		const activeFilter = getUserActiveFilter(req.userId);
		const station = EXPLICIT_FILTER_KEYS.some((key) => body[key] !== undefined) ? stationFromBody(body) : activeFilter.station;
		const limit = Number(body.limit) || 8;
		const excludeIds = Array.isArray(body.excludeIds) ? (body.excludeIds as number[]) : [];

		// Narrow stations have fewer releases than the client's "recently played" window:
		// cycle through the pool again instead of starving the radio. Once everything new
		// has been heard, an "unheard only" station keeps going with replays.
		const attempts: Array<[StationFilter, number[]]> = [
			[station, excludeIds],
			[station, []],
		];
		if (station.unplayedOnly) {
			const replays = { ...station, unplayedOnly: false };
			attempts.push([replays, excludeIds], [replays, []]);
		}
		let releases: ReturnType<typeof statements.pickRandomActiveBatch> = [];
		for (const [candidate, exclude] of attempts) {
			releases = statements.pickRandomActiveBatch({ station: candidate, userId: req.userId, limit, excludeIds: exclude });
			if (releases.length > 0) break;
		}
		res.json({ releases, currentFilter: activeFilter });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/filters", (req, res) => {
	try {
		const genreCounts = statements.getGenreCounts();
		res.json({
			genres: genreCounts.map((g) => g.genre),
			genreCounts,
			years: statements.getDistinctYears(),
			currentFilter: getUserActiveFilter(req.userId),
		});
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.post("/api/filter/count", (req, res) => {
	try {
		res.json(statements.countMatching.get({ station: stationFromBody(req.body || {}), userId: req.userId }));
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.post("/api/filter/preview", (req, res) => {
	try {
		const body = (req.body || {}) as Record<string, unknown>;
		res.json(
			statements.previewMatching({ station: stationFromBody(body), userId: req.userId, sampleSize: Number(body.sampleSize) || 8 }),
		);
	} catch (err) {
		sendCatalogError(res, err);
	}
});

app.post("/api/filter", (req, res) => {
	try {
		const station = stationFromBody(req.body || {});
		const matching = statements.countMatching.get({ station, userId: req.userId });
		if (matching.count === 0) {
			res.status(400).json({ error: "No active releases found matching filter query." });
			return;
		}
		statements.updateUserSettings(req.userId, { filter_json: station });
		res.json({ success: true, matchingCount: matching.count, currentFilter: toActiveFilter(station) });
	} catch (err) {
		res.status(400).json({ error: (err as Error).message });
	}
});

// Saved stations ("presets") of the current listener.
app.get("/api/presets", (req, res) => {
	try {
		res.json({ presets: statements.listStationPresets(req.userId) });
	} catch (err) {
		sendCatalogError(res, err);
	}
});

app.post("/api/presets", (req, res) => {
	try {
		const body = (req.body || {}) as Record<string, unknown>;
		res.json({ preset: statements.createStationPreset(req.userId, body.name, body.filter) });
	} catch (err) {
		sendCatalogError(res, err);
	}
});

app.put("/api/presets/:id", (req, res) => {
	try {
		const id = parsePresetId(req.params.id);
		const body = (req.body || {}) as Record<string, unknown>;
		const preset = id ? statements.updateStationPreset(req.userId, id, { name: body.name, filter: body.filter }) : null;
		if (!preset) {
			res.status(404).json({ error: "Preset not found" });
			return;
		}
		res.json({ preset });
	} catch (err) {
		sendCatalogError(res, err);
	}
});

app.delete("/api/presets/:id", (req, res) => {
	try {
		const id = parsePresetId(req.params.id);
		if (!id || !statements.deleteStationPreset(req.userId, id)) {
			res.status(404).json({ error: "Preset not found" });
			return;
		}
		res.json({ success: true });
	} catch (err) {
		sendCatalogError(res, err);
	}
});

app.get("/api/auth/me", (req, res) => {
	try {
		const user = statements.getUser(req.userId) || null;
		const masterOnline = user?.oauth_provider === "github" ? hasActiveMasterForUser(user.id) : false;
		res.json({ user, masterOnline });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/user/settings", (req, res) => {
	try {
		const settings = statements.getUserSettings(req.userId);
		const rawRelease = settings.last_torrent_id ? statements.getTorrentById.get(settings.last_torrent_id) ?? null : null;
		const last_release = rawRelease && rawRelease.status === "active" ? rawRelease : null;
		res.json({ ...settings, last_release });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.post("/api/user/settings", (req, res) => {
	try {
		const { pinned_release_id, filter_json } = req.body || {};
		res.json(statements.updateUserSettings(req.userId, { pinned_release_id, filter_json }));
	} catch (err) {
		res.status(400).json({ error: (err as Error).message });
	}
});

app.post("/api/user/playback", (req, res) => {
	try {
		const { volume, position, duration, isPlaying, shuffle, shuffleMode, loopMode, deviceId, last_torrent_id, last_filename } =
			req.body || {};
		const rawDeviceHeader = req.headers["x-device-id"];
		const activeDeviceId = deviceId || (Array.isArray(rawDeviceHeader) ? rawDeviceHeader[0] : rawDeviceHeader);

		const updates: Parameters<typeof statements.updateUserSettings>[1] = {};
		if (volume !== undefined && volume !== null) updates.volume = Number(volume);
		if (position !== undefined && position !== null) updates.playback_position = Number(position);
		if (duration !== undefined && duration !== null) updates.playback_duration = Number(duration);
		if (isPlaying !== undefined && isPlaying !== null) updates.playback_state = isPlaying ? "playing" : "paused";
		if (shuffleMode !== undefined && shuffleMode !== null) updates.shuffle_mode = shuffleMode;
		else if (shuffle !== undefined && shuffle !== null) updates.shuffle = shuffle;
		if (loopMode !== undefined && loopMode !== null) updates.loop_mode = loopMode;
		if (activeDeviceId !== undefined) updates.active_device_id = String(activeDeviceId).slice(0, 80);
		if (last_torrent_id !== undefined) updates.last_torrent_id = last_torrent_id;
		if (last_filename !== undefined) updates.last_filename = last_filename;

		const settings = statements.updateUserSettings(req.userId, updates);
		res.json({
			volume: settings.volume,
			playbackPosition: settings.playback_position,
			playbackDuration: settings.playback_duration,
			playbackState: settings.playback_state,
			shuffleMode: settings.shuffle_mode,
			loopMode: settings.loop_mode,
			activeDeviceId: settings.active_device_id,
		});
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/user/favorites", (req, res) => {
	try {
		res.json({ favorites: statements.getUserFavorites(req.userId) });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.post("/api/user/favorites/track", (req, res) => {
	try {
		const { title, filename, genre, year_start, year_end, torrent_id } = req.body || {};
		if (!title || !filename) {
			res.status(400).json({ error: "Missing title or filename" });
			return;
		}
		const isFavorite = statements.toggleFavoriteTrack(
			{
				title: String(title),
				filename: String(filename),
				genre: genre ?? null,
				year_start: year_start ?? null,
				year_end: year_end ?? null,
				torrent_id: torrent_id ?? null,
			},
			req.userId,
		);
		res.json({ success: true, isFavorite });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.post("/api/user/favorites/release", (req, res) => {
	try {
		const id = parseInt(String(req.body?.id || req.body?.torrent_id || ""), 10);
		if (!id) {
			res.status(400).json({ error: "Missing release id" });
			return;
		}
		res.json({ success: true, isFavorite: statements.toggleFavoriteRelease(id, req.userId) });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/user/history", (req, res) => {
	try {
		const page = parseInt(String(req.query.page || "1"), 10) || 1;
		const limit = parseInt(String(req.query.limit || "40"), 10) || 40;
		res.json(statements.getUserHistory(req.userId, { page, limit }));
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.post("/api/user/history", (req, res) => {
	try {
		const { torrent_id, title, filename, genre, year_start, year_end } = req.body || {};
		const tid = parseInt(String(torrent_id || ""), 10);
		if (!tid || !title || !filename) {
			res.status(400).json({ error: "Missing torrent_id, title, or filename" });
			return;
		}

		statements.markPlayed.run(Date.now(), tid);
		const info = statements.addUserHistory(req.userId, {
			torrent_id: tid,
			title: String(title),
			filename: String(filename),
			genre: genre ?? null,
			year_start: year_start ?? null,
			year_end: year_end ?? null,
		});
		statements.updateUserSettings(req.userId, { last_torrent_id: tid, last_filename: String(filename), playback_position: 0 });
		res.json({ success: true, historyId: Number(info.lastInsertRowid) });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/user/history/prev", (req, res) => {
	try {
		const currentHistoryId =
			typeof req.query.currentHistoryId === "string" ? parseInt(req.query.currentHistoryId, 10) || null : null;
		const prevItem = statements.getPreviousUserHistory(req.userId, currentHistoryId);
		if (!prevItem) {
			res.status(404).json({ error: "No previous track in history." });
			return;
		}
		res.json({
			historyId: prevItem.id,
			filename: prevItem.filename,
			release: {
				id: prevItem.torrent_id,
				title: prevItem.release_title || prevItem.title,
				magnet: prevItem.magnet,
				genre: prevItem.release_genre ?? prevItem.genre,
				year: prevItem.release_year ?? prevItem.year_start,
				year_start: prevItem.release_year_start ?? prevItem.year_start,
				year_end: prevItem.release_year_end ?? prevItem.year_end,
			},
		});
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/releases", (req, res) => {
	try {
		const q = (key: string) => (typeof req.query[key] === "string" ? (req.query[key] as string) : undefined);
		res.json(
			statements.getReleases(
				{ page: q("page"), limit: q("limit"), search: q("search"), status: q("status"), sortBy: q("sortBy"), order: q("order") },
				req.userId,
			),
		);
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/releases/counts", (req, res) => {
	try {
		res.json(statements.getReleaseCounts(req.userId));
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/releases/:id", (req, res) => {
	try {
		const row = statements.getTorrentById.get(parseInt(String(req.params.id), 10));
		if (!row) {
			res.status(404).json({ error: "Release not found" });
			return;
		}
		res.json(row);
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.get("/api/releases/:id/files", (req, res) => {
	try {
		const id = parseInt(String(req.params.id), 10);
		const row = statements.getFileList.get(id);
		if (!row) {
			res.status(404).json({ error: "Release not found" });
			return;
		}

		let files: AudioFileEntry[] = [];
		let cached = false;
		if (row.file_list) {
			try {
				const parsed = JSON.parse(row.file_list) as AudioFileEntry[];
				if (Array.isArray(parsed) && parsed.length > 0) {
					files = parsed;
					cached = true;
				}
			} catch {}
		}
		res.json({ id, title: row.title, magnet: row.magnet, files, cached });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.post("/api/releases/:id/files", (req, res) => {
	try {
		const id = parseInt(String(req.params.id), 10);
		if (!statements.getTorrentById.get(id)) {
			res.status(404).json({ error: "Release not found" });
			return;
		}

		const rawFiles = req.body?.files;
		if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
			res.status(400).json({ error: "Missing files list" });
			return;
		}

		const cleanFiles: AudioFileEntry[] = rawFiles
			.slice(0, 600)
			.filter((f: unknown): f is { name: string; path?: unknown; length?: unknown } =>
				Boolean(f && typeof (f as { name?: unknown }).name === "string" && (f as { name: string }).name.trim()),
			)
			.map((f) => ({
				name: String(f.name).slice(0, 500),
				path: String(f.path || f.name).slice(0, 800),
				length: Math.max(0, parseInt(String(f.length), 10) || 0),
			}));

		if (cleanFiles.length > 0) statements.updateFileList.run(JSON.stringify(cleanFiles), id);
		res.json({ success: true, id, count: cleanFiles.length });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

app.post("/api/releases/:id/status", (req, res) => {
	try {
		const id = parseInt(String(req.params.id), 10);
		const { status } = req.body || {};
		if (!["active", "banned", "dead"].includes(status)) {
			res.status(400).json({ error: "Invalid status" });
			return;
		}
		statements.updateStatus.run(status, id);
		res.json({ success: true, id, status });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

export function createVdsHttpServer() {
	const httpServer = http.createServer(app);
	attachSignalingServer(httpServer);
	return httpServer;
}

function isEntryPoint(): boolean {
	if (typeof import.meta.main === "boolean") return import.meta.main;
	const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
	return Boolean(invoked) && fileURLToPath(import.meta.url).toLowerCase() === invoked.toLowerCase();
}

if (isEntryPoint()) {
	if (!fs.existsSync(path.join(PUBLIC_DIR, "index.html"))) {
		console.warn("[VDS Server] public/index.html is missing — run `pnpm build` to build the web UI.");
	}
	const PORT = Number(process.env.PORT) || 3000;
	createVdsHttpServer().listen(PORT, () => {
		console.log(`[VDS Server] Web UI + Catalog + Auth + WS Signaling at http://localhost:${PORT} (zero torrent traffic)`);
	});
}
