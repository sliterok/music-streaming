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
import type { FilterPreview, StationPreset } from "../src/shared/station-filter.ts";
import type {
	ActiveFilterState,
	AuthMePayload,
	DemoStatus,
	PairedEngineInfo,
	PairingInfoPayload,
	PairingPollPayload,
	PairingStartPayload,
	UserProfile,
	UserSettingsRow,
} from "../src/shared/types.ts";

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

describe("stations", () => {
	const ids: Record<string, number> = {};
	let guest = "";

	async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; as?: string } = {}) {
		const res = await fetch(`${base}${path}`, {
			method: init.method ?? (init.body === undefined ? "GET" : "POST"),
			headers: { "Content-Type": "application/json", "x-user-id": init.as ?? guest },
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
		});
		return { status: res.status, body: (await res.json()) as T };
	}
	const count = async (station: Record<string, unknown>) =>
		(await api<{ count: number }>("/api/filter/count", { body: { station } })).body.count;
	const newGuest = async () => String(((await (await fetch(`${base}/api/auth/me`)).json()) as AuthMePayload).user?.id);

	beforeAll(async () => {
		guest = await newGuest();
		const insert = db.prepare(
			"INSERT INTO torrents (title, magnet, genre, year, year_start, year_end, status) VALUES (?, ?, ?, ?, ?, ?, 'active')",
		);
		const rows: Array<[string, string | null, number]> = [
			["Zeta Artist - Night Shift", "Zetawave, Zetadub", 1994],
			["Zeta Artist - Night Shift (Live)", "Zetawave", 1996],
			["Кино - Группа крови", "Zetawave, Zetarock", 1988],
			["Other - Daylight", "Zetadub", 2004],
			["Nameless - Untagged", null, 1995],
		];
		rows.forEach(([title, genre, year], i) => {
			insert.run(title, `magnet:?xt=urn:btih:${String(i).padStart(40, "f")}`, genre, year, year, year);
			ids[title] = (db.prepare("SELECT id FROM torrents WHERE title = ?").get(title) as { id: number }).id;
		});
	});

	test("genre groups, exclusions, eras and title words shape the pool", async () => {
		expect(await count({ groups: [{ genres: ["Zetawave"] }] })).toBe(3);
		expect(await count({ groups: [{ genres: ["Zetawave"] }], excludeGenres: ["Zetadub"] })).toBe(2);
		// Untagged releases survive genre exclusions.
		expect(await count({ titleInclude: ["Untagged"], excludeGenres: ["Zetadub"] })).toBe(1);
		expect(await count({ groups: [{ genres: ["Zetawave"] }], titleExclude: ["live"] })).toBe(2);
		expect(await count({ titleInclude: ["zeta artist"] })).toBe(2);
		// SQLite only folds ASCII case: a lowercase Cyrillic word still finds the capitalized title.
		expect(await count({ titleInclude: ["кино"] })).toBe(1);
		expect(await count({ groups: [{ operator: "AND", genres: ["Zetawave", "Zetadub"] }] })).toBe(1);
		expect(await count({ conjunction: "AND", groups: [{ genres: ["Zetawave"] }, { genres: ["Zetarock"] }] })).toBe(1);
		expect(await count({ groups: [{ genres: ["Zetawave"] }], yearFrom: 1990, yearTo: 1999 })).toBe(2);
		// Older clients send genre groups and an era without the `station` wrapper.
		const legacy = await api<{ count: number }>("/api/filter/count", {
			body: { genreConstructor: { conjunction: "AND", groups: [{ operator: "OR", genres: ["Zetadub"] }] }, yearFrom: 2000 },
		});
		expect(legacy.body.count).toBe(1);
	});

	test("the preview counts, samples and suggests genres to narrow by", async () => {
		const { body } = await api<FilterPreview>("/api/filter/preview", {
			body: { station: { groups: [{ genres: ["Zetawave"] }] }, sampleSize: 2 },
		});
		expect(body.count).toBe(3);
		expect(body.sample).toHaveLength(2);
		const pool = [ids["Zeta Artist - Night Shift"], ids["Zeta Artist - Night Shift (Live)"], ids["Кино - Группа крови"]];
		for (const release of body.sample) expect(pool).toContain(release.id);
		expect(body.topGenres).toEqual([
			{ genre: "Zetadub", count: 1 },
			{ genre: "Zetarock", count: 1 },
		]);
		const genres = (await api<{ genreCounts: Array<{ genre: string; count: number }> }>("/api/filters")).body.genreCounts;
		expect(genres).toEqual(expect.arrayContaining([{ genre: "Zetawave", count: 3 }]));
	});

	test("liked-only and unheard-only follow the listener; a fully heard station replays", async () => {
		const liked = ids["Other - Daylight"] as number;
		const heard = ids["Zeta Artist - Night Shift"] as number;
		await api("/api/user/favorites/release", { body: { id: liked } });
		expect(await count({ groups: [{ genres: ["Zetadub"] }], likedOnly: true })).toBe(1);

		const unheard = { groups: [{ genres: ["Zetadub"] }], unplayedOnly: true };
		expect(await count(unheard)).toBe(2);
		const play = (torrentId: number, title: string) =>
			api("/api/user/history", { body: { torrent_id: torrentId, title, filename: "01.mp3", genre: "Zetadub", year_start: 2000, year_end: 2000 } });
		await play(heard, "Zeta Artist - Night Shift");
		expect(await count(unheard)).toBe(1);
		// Another listener's history is theirs alone.
		expect(await api<{ count: number }>("/api/filter/count", { body: { station: unheard }, as: await newGuest() })).toMatchObject({
			body: { count: 2 },
		});

		const applied = await api<{ currentFilter: ActiveFilterState }>("/api/filter", { body: { station: unheard } });
		expect(applied.status).toBe(200);
		expect(applied.body.currentFilter.station).toMatchObject({ unplayedOnly: true, groups: [{ operator: "OR", genres: ["Zetadub"] }] });
		expect((await api<DemoStatus>("/api/status")).body.currentFilter.station.unplayedOnly).toBe(true);

		const pick = async () =>
			(await api<{ releases: Array<{ id: number }> }>("/api/catalog/pick", { body: { limit: 5, excludeIds: [] } })).body.releases
				.map((r) => r.id)
				.sort();
		expect(await pick()).toEqual([liked]);
		await play(liked, "Other - Daylight");
		expect(await pick()).toEqual([heard, liked].sort());

		expect((await api("/api/filter", { body: { station: { titleInclude: ["no such words anywhere"] } } })).status).toBe(400);
	});

	test("presets are per listener, uniquely named and editable", async () => {
		const filter = { groups: [{ genres: ["Zetawave"] }], titleExclude: ["live"] };
		const created = await api<{ preset: StationPreset }>("/api/presets", { body: { name: "  Night   drive ", filter } });
		expect(created.status).toBe(200);
		expect(created.body.preset).toMatchObject({ name: "Night drive", filter: { titleExclude: ["live"], likedOnly: false } });
		const id = created.body.preset.id;

		expect((await api("/api/presets", { body: { name: "night DRIVE", filter } })).status).toBe(409);
		expect((await api("/api/presets", { body: { name: "   ", filter } })).status).toBe(400);
		await api("/api/presets", { body: { name: "Afternoon", filter: { yearFrom: 2000 } } });

		const renamed = await api<{ preset: StationPreset }>(`/api/presets/${id}`, { method: "PUT", body: { name: "Late night" } });
		expect(renamed.body.preset).toMatchObject({ id, name: "Late night", filter: { titleExclude: ["live"] } });
		const retuned = await api<{ preset: StationPreset }>(`/api/presets/${id}`, { method: "PUT", body: { filter: { likedOnly: true } } });
		expect(retuned.body.preset).toMatchObject({ name: "Late night", filter: { likedOnly: true, groups: [] } });
		expect((await api(`/api/presets/${id}`, { method: "PUT", body: { name: "afternoon" } })).status).toBe(409);

		const listed = (await api<{ presets: StationPreset[] }>("/api/presets")).body.presets.map((p) => p.name);
		expect(listed).toEqual(["Afternoon", "Late night"]);

		const stranger = await newGuest();
		expect((await api<{ presets: StationPreset[] }>("/api/presets", { as: stranger })).body.presets).toEqual([]);
		expect((await api(`/api/presets/${id}`, { method: "DELETE", as: stranger })).status).toBe(404);
		expect((await api(`/api/presets/${id}`, { method: "DELETE" })).status).toBe(200);
		expect((await api(`/api/presets/${id}`, { method: "DELETE" })).status).toBe(404);
		expect((await api<{ presets: StationPreset[] }>("/api/presets")).body.presets.map((p) => p.name)).toEqual(["Afternoon"]);
	});

	test("playback state persists last_release for restore on startup", async () => {
		const releaseId = ids["Zeta Artist - Night Shift"] as number;
		const fullPath = "Zeta Artist - Night Shift/WEB 2014/02 - Night Shift.mp3";
		const saved = await api("/api/user/playback", {
			body: {
				last_torrent_id: releaseId,
				last_filename: fullPath,
				position: 134.5,
				duration: 330,
				isPlaying: false,
			},
		});
		expect(saved.status).toBe(200);

		const settings = await api<UserSettingsRow>("/api/user/settings");
		expect(settings.status).toBe(200);
		expect(settings.body).toMatchObject({
			last_torrent_id: releaseId,
			last_filename: fullPath,
			playback_position: 134.5,
			playback_duration: 330,
			last_release: { id: releaseId, title: "Zeta Artist - Night Shift" },
		});

		// Demo status exposes basename for display while preserving full filePath for exact matching.
		const demoStatus = await api<DemoStatus>("/api/status");
		expect(demoStatus.body).toMatchObject({
			filename: "02 - Night Shift.mp3",
			filePath: fullPath,
			trackTitle: "02 - Night Shift.mp3",
		});

		// Banned/dead releases are not offered for restore.
		db.prepare("UPDATE torrents SET status = 'dead' WHERE id = ?").run(releaseId);
		const afterDead = await api<UserSettingsRow>("/api/user/settings");
		expect(afterDead.body.last_release).toBeNull();
		db.prepare("UPDATE torrents SET status = 'active' WHERE id = ?").run(releaseId);
	});
});

describe("headless engine pairing", () => {
	test("pairs a headless engine via one-time code, authenticates signaling, and revokes live", async () => {
		const startRes = await fetch(`${base}/api/pair/start`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ deviceName: "ubuntu-box" }),
		});
		expect(startRes.status).toBe(200);
		const started = (await startRes.json()) as PairingStartPayload;
		expect(started.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
		expect(started.pairUrl).toContain(`?pair=${started.code}`);

		const infoRes = await fetch(`${base}/api/pair/info?code=${encodeURIComponent(started.code)}`);
		expect(infoRes.status).toBe(200);
		expect((await infoRes.json()) as PairingInfoPayload).toMatchObject({
			code: started.code,
			deviceName: "ubuntu-box",
			status: "pending",
		});

		// Guests cannot approve pairing.
		const guestApprove = await fetch(`${base}/api/pair/approve`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code: started.code }),
		});
		expect(guestApprove.status).toBe(401);

		// Wrong poll secret cannot inspect or steal the pairing.
		const badPoll = (await (
			await fetch(`${base}/api/pair/poll?code=${encodeURIComponent(started.code)}&secret=wrong`)
		).json()) as PairingPollPayload;
		expect(badPoll.status).toBe("expired");

		const account = await devLogin("headless-owner");
		const approveRes = await fetch(`${base}/api/pair/approve`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: account.cookie },
			body: JSON.stringify({ code: started.code, name: "Home Ubuntu" }),
		});
		expect(approveRes.status).toBe(200);

		const polled = (await (
			await fetch(`${base}/api/pair/poll?code=${encodeURIComponent(started.code)}&secret=${encodeURIComponent(started.pollSecret)}`)
		).json()) as PairingPollPayload;
		expect(polled.status).toBe("approved");
		if (polled.status !== "approved") throw new Error("expected approved");
		expect(polled.engineToken.startsWith("tre_")).toBe(true);
		expect(polled.deviceName).toBe("Home Ubuntu");

		// Second poll cannot replay the one-time token delivery.
		const replay = (await (
			await fetch(`${base}/api/pair/poll?code=${encodeURIComponent(started.code)}&secret=${encodeURIComponent(started.pollSecret)}`)
		).json()) as PairingPollPayload;
		expect(replay.status).toBe("expired");

		// Engine token authenticates ICE servers and Master WebSocket signaling.
		const iceRes = await fetch(`${base}/api/rtc/ice-servers`, {
			headers: { Authorization: `Bearer ${polled.engineToken}` },
		});
		expect(iceRes.status).toBe(200);

		const ws = new WebSocket(`${base.replace("http", "ws")}/api/signal?role=master&device=Home%20Ubuntu`, {
			headers: { Authorization: `Bearer ${polled.engineToken}` },
		} as never);
		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			ws.onerror = () => reject(new Error("master ws failed"));
		});

		const listRes = await fetch(`${base}/api/engines`, { headers: { Cookie: account.cookie } });
		const listed = (await listRes.json()) as { engines: PairedEngineInfo[] };
		const found = listed.engines.find((e) => e.id === polled.engineId);
		expect(found).toMatchObject({ id: polled.engineId, name: "Home Ubuntu", online: true });

		// Revoking the paired engine immediately disconnects its live signaling socket.
		const closedCode = new Promise<number>((resolve) => {
			ws.onclose = (ev) => resolve(ev.code);
		});
		const revokeRes = await fetch(`${base}/api/engines/${polled.engineId}`, {
			method: "DELETE",
			headers: { Cookie: account.cookie },
		});
		expect(revokeRes.status).toBe(200);
		expect(await closedCode).toBe(4002);

		// Revoked token is rejected on subsequent API calls.
		const afterRevoke = await fetch(`${base}/api/rtc/ice-servers`, {
			headers: { Authorization: `Bearer ${polled.engineToken}` },
		});
		expect(afterRevoke.status).toBe(401);
	});
});
