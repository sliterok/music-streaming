import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import db from "../src/server/db.ts";
import { createVdsHttpServer } from "../src/server/server.ts";
import {
	consumeOneTimeAuthTicket,
	createOneTimeAuthTicket,
	parseCookieHeader,
	signOAuthState,
	signUserSessionToken,
	verifyOAuthState,
	verifyUserSessionToken,
} from "../src/server/signaling.ts";
import type { AuthMePayload, UserProfile } from "../src/shared/types.ts";

const server = createVdsHttpServer();
let base = "";

beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.closeAllConnections?.();
	server.close();
});

function cookiesOf(res: Response): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of res.headers.getSetCookie()) {
		const [pair = ""] = raw.split(";");
		const idx = pair.indexOf("=");
		out[pair.slice(0, idx).trim()] = pair.slice(idx + 1);
	}
	return out;
}

async function devLogin(username = "octocat"): Promise<{ user: UserProfile; token: string; cookie: string }> {
	const res = await fetch(`${base}/api/auth/dev-login`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ username }),
	});
	expect(res.status).toBe(200);
	const cookies = cookiesOf(res);
	const body = (await res.json()) as { user: UserProfile };
	const token = cookies.radio_auth_token ?? "";
	return { user: body.user, token, cookie: `radio_auth_token=${token}` };
}

describe("signed tokens", () => {
	test("session tokens verify and reject tampering or expiry", () => {
		const token = signUserSessionToken(42);
		expect(verifyUserSessionToken(token)).toBe(42);
		const [payload, sig] = token.split(".");
		expect(verifyUserSessionToken(`${payload}x.${sig}`)).toBeNull();
		expect(verifyUserSessionToken(`${payload}.${sig}x`)).toBeNull();
		expect(verifyUserSessionToken(signUserSessionToken(42, -1))).toBeNull();
		expect(verifyUserSessionToken("")).toBeNull();
	});

	test("OAuth state carries the desktop hand-off", () => {
		const state = signOAuthState({ desktopPort: 51234, desktopNonce: "ab".repeat(16) });
		expect(verifyOAuthState(state)).toMatchObject({ desktopPort: 51234, desktopNonce: "ab".repeat(16) });
		expect(verifyOAuthState(`${state}0`)).toBeNull();
	});

	test("desktop tickets are single-use and unforgeable", () => {
		const ticket = createOneTimeAuthTicket(7);
		expect(consumeOneTimeAuthTicket(ticket)).toBe(7);
		expect(consumeOneTimeAuthTicket(ticket)).toBeNull();
		const [id] = ticket.split(".");
		expect(consumeOneTimeAuthTicket(`${id}.forged`)).toBeNull();
	});

	test("cookie parsing", () => {
		expect(parseCookieHeader("a=1; radio_auth_token=xyz; b=2", "radio_auth_token")).toBe("xyz");
		expect(parseCookieHeader(undefined, "radio_auth_token")).toBeNull();
	});
});

describe("identity", () => {
	test("anonymous visitors get a guest profile cookie", async () => {
		const res = await fetch(`${base}/api/auth/me`);
		const me = (await res.json()) as AuthMePayload;
		expect(me.user?.oauth_provider).toBe("guest");
		expect(cookiesOf(res).radio_user_id).toBe(String(me.user?.id));
		expect(me.masterOnline).toBe(false);
	});

	test("GitHub accounts require the signed token; a bare id is not enough", async () => {
		const { user, cookie } = await devLogin();
		expect(user.oauth_provider).toBe("github");

		const withToken = (await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json()) as AuthMePayload;
		expect(withToken.user?.id).toBe(user.id);

		const spoofed = (await (
			await fetch(`${base}/api/auth/me`, { headers: { "x-user-id": String(user.id), cookie: `radio_user_id=${user.id}` } })
		).json()) as AuthMePayload;
		expect(spoofed.user?.id).not.toBe(user.id);
		expect(spoofed.user?.oauth_provider).toBe("guest");
	});

	test("guests can keep using their id header", async () => {
		const first = (await (await fetch(`${base}/api/auth/me`)).json()) as AuthMePayload;
		const again = (await (await fetch(`${base}/api/auth/me`, { headers: { "x-user-id": String(first.user?.id) } })).json()) as AuthMePayload;
		expect(again.user?.id).toBe(first.user?.id);
	});

	test("ICE servers and session tokens are for GitHub accounts only", async () => {
		expect((await fetch(`${base}/api/rtc/ice-servers`)).status).toBe(401);
		expect((await fetch(`${base}/api/auth/session-token`)).status).toBe(401);

		const { user, token } = await devLogin();
		const ice = (await (await fetch(`${base}/api/rtc/ice-servers`, { headers: { Authorization: `Bearer ${token}` } })).json()) as {
			iceServers: Array<{ urls: string | string[] }>;
			turnConfigured: boolean;
		};
		expect(JSON.stringify(ice.iceServers)).toContain("stun.cloudflare.com");
		expect(ice.turnConfigured).toBe(false);

		const session = (await (await fetch(`${base}/api/auth/session-token`, { headers: { Authorization: `Bearer ${token}` } })).json()) as {
			sessionToken: string;
		};
		expect(verifyUserSessionToken(session.sessionToken)).toBe(user.id);
	});

	test("the desktop WebView redeems a loopback ticket exactly once", async () => {
		const { user } = await devLogin();
		const ticket = createOneTimeAuthTicket(user.id);
		const redeem = () =>
			fetch(`${base}/api/auth/exchange-ticket`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ticket }),
			});
		const first = await redeem();
		expect(first.status).toBe(200);
		expect(verifyUserSessionToken(cookiesOf(first).radio_auth_token)).toBe(user.id);
		expect((await redeem()).status).toBe(401);
	});
});

describe("signaling", () => {
	const wsUrl = () => `${base.replace("http", "ws")}/api/signal`;

	test("unauthenticated sockets are refused", async () => {
		const ws = new WebSocket(`${wsUrl()}?role=slave`);
		const closed = await new Promise<boolean>((resolve) => {
			ws.onopen = () => resolve(false);
			ws.onerror = () => resolve(true);
			ws.onclose = () => resolve(true);
		});
		expect(closed).toBe(true);
	});

	test("a master socket marks the account online", async () => {
		const { token, cookie } = await devLogin("signal-tester");
		const ws = new WebSocket(`${wsUrl()}?role=master`, { headers: { Authorization: `Bearer ${token}` } } as never);
		const state = await new Promise<{ type: string; masterOnline: boolean }>((resolve, reject) => {
			ws.onmessage = (ev) => resolve(JSON.parse(String(ev.data)));
			ws.onerror = () => reject(new Error("socket error"));
		});
		expect(state).toMatchObject({ type: "room-state", masterOnline: true });
		const me = (await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json()) as AuthMePayload;
		expect(me.masterOnline).toBe(true);
		ws.close();
	});
});

describe("catalog", () => {
	test("narrow stations cycle instead of running dry", async () => {
		const insert = db.prepare("INSERT INTO torrents (title, magnet, genre, year, year_start, year_end, status) VALUES (?, ?, 'TinyGenre', 2000, 2000, 2000, 'active')");
		const ids: number[] = [];
		for (let i = 0; i < 2; i++) {
			insert.run(`Tiny ${i}`, `magnet:?xt=urn:btih:${String(i).padStart(40, "a")}`);
		}
		for (const row of db.prepare("SELECT id FROM torrents WHERE genre = 'TinyGenre'").all() as Array<{ id: number }>) ids.push(row.id);
		const pick = async (excludeIds: number[]) =>
			(await (
				await fetch(`${base}/api/catalog/pick`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ limit: 5, excludeIds, genreConstructor: { conjunction: "AND", groups: [{ operator: "OR", genres: ["TinyGenre"] }] } }),
				})
			).json()) as { releases: Array<{ id: number }> };
		expect((await pick([])).releases).toHaveLength(2);
		expect((await pick(ids)).releases.length).toBeGreaterThan(0);
	});
});
