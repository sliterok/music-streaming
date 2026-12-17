import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import WebTorrent from "webtorrent";
import { LocalP2PEngine } from "../src/engine/local-engine.ts";
import { startLocalP2PServer, type LocalServerHandle } from "../src/engine/local-server.ts";
import { SettingsStore } from "../src/engine/settings-store.ts";
import type { SeedingStats } from "../src/shared/types.ts";

const TOKEN = "local-test-token";
const VDS = "https://radio.example.test";
const settingsPath = path.join(process.env.TEST_TMP_DIR || ".", "local", "engine-settings.json");
const opened: string[] = [];
const authCallbacks: Array<{ ok: boolean; error?: string }> = [];
let handle: LocalServerHandle;
let base = "";

beforeAll(async () => {
	// No DHT, trackers, LSD or uTP: the engine never touches the network in tests.
	const client = new WebTorrent({ dht: false, tracker: false, lsd: false, utp: false, webSeeds: false, torrentPort: 0 } as never);
	const engine = new LocalP2PEngine({ client, settings: new SettingsStore(settingsPath), shell: "standalone" });
	handle = await startLocalP2PServer({
		port: 0,
		token: TOKEN,
		vdsUrl: VDS,
		engine,
		openExternal: (url) => {
			opened.push(url);
			return true;
		},
		onAuthCallback: (result) => authCallbacks.push(result),
	});
	base = `http://127.0.0.1:${handle.port}`;
});

afterAll(async () => {
	await handle?.close();
});

const authed = (route: string, init: RequestInit = {}) =>
	fetch(`${base}${route}`, { ...init, headers: { "X-Local-Token": TOKEN, "Content-Type": "application/json", ...(init.headers ?? {}) } });

describe("local bridge", () => {
	test("every engine route requires the launch token", async () => {
		expect((await fetch(`${base}/health`)).status).toBe(401);
		expect((await fetch(`${base}/health`, { headers: { "X-Local-Token": "wrong" } })).status).toBe(401);
		expect((await fetch(`${base}/stream?slotId=1`)).status).toBe(401);
		const health = await (await authed("/health")).json();
		expect(health).toMatchObject({ ok: true, mode: "local-p2p", allowedOrigin: VDS });
	});

	test("only the VDS origin may call the bridge from a browser", async () => {
		const allowed = await fetch(`${base}/health`, { method: "OPTIONS", headers: { Origin: VDS } });
		expect(allowed.status).toBe(204);
		expect(allowed.headers.get("access-control-allow-origin")).toBe(VDS);
		expect(allowed.headers.get("access-control-allow-private-network")).toBe("true");
		const evil = await fetch(`${base}/health`, { headers: { Origin: "https://evil.example", "X-Local-Token": TOKEN } });
		expect(evil.status).toBe(403);
	});

	test("launch URLs carry the port and token", () => {
		expect(handle.browserUrl).toBe(`${VDS}?port=${handle.port}&token=${TOKEN}`);
		expect(handle.launchUrl).toBe(handle.browserUrl);
	});

	test("GitHub sign-in hands a ticket back over the loopback callback once", async () => {
		const start = (await (await authed("/auth/start", { method: "POST", body: "{}" })).json()) as { ok: boolean; url: string };
		expect(start.ok).toBe(true);
		expect(opened.at(-1)).toBe(start.url);
		const url = new URL(start.url);
		expect(url.origin + url.pathname).toBe(`${VDS}/auth/github`);
		expect(url.searchParams.get("desktop_port")).toBe(String(handle.port));
		const nonce = url.searchParams.get("desktop_nonce") ?? "";
		expect(nonce.length).toBeGreaterThanOrEqual(16);

		const forged = await fetch(`${base}/auth/callback?ticket=abc.def&nonce=not-the-nonce`);
		expect(forged.status).toBe(400);
		expect(await (await authed("/auth/pending")).json()).toEqual({});

		const callback = await fetch(`${base}/auth/callback?ticket=ticket-123.sig&nonce=${nonce}`);
		expect(callback.status).toBe(200);
		expect(callback.headers.get("content-type")).toContain("text/html");
		expect(authCallbacks.at(-1)).toEqual({ ok: true });

		expect((await fetch(`${base}/auth/callback?ticket=ticket-123.sig&nonce=${nonce}`)).status).toBe(400);
		expect(await (await authed("/auth/pending")).json()).toEqual({ ticket: "ticket-123.sig", error: null });
		expect(await (await authed("/auth/pending")).json()).toEqual({});
	});

	test("only http(s) and magnet links are handed to the OS", async () => {
		const bad = await authed("/open-external", { method: "POST", body: JSON.stringify({ url: "file:///etc/passwd" }) });
		expect(bad.status).toBe(400);
		const magnet = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567";
		const ok = await authed("/open-external", { method: "POST", body: JSON.stringify({ url: magnet }) });
		expect(await ok.json()).toEqual({ ok: true });
		expect(opened.at(-1)).toBe(magnet);
	});

	test("seeding settings are sanitized and persisted", async () => {
		const res = await authed("/engine/seeding", { method: "POST", body: JSON.stringify({ mode: "last_n", maxFiles: 9999 }) });
		const stats = (await res.json()) as SeedingStats;
		expect(stats.config).toMatchObject({ mode: "last_n", maxFiles: 500 });
		expect(JSON.parse(fs.readFileSync(settingsPath, "utf8")).seeding.mode).toBe("last_n");

		const engineStats = await (await authed("/engine/stats")).json();
		expect(engineStats).toMatchObject({ seeding: { config: { mode: "last_n" } }, master: { state: expect.any(String) } });
	});

	test("status reports an idle engine before any candidates arrive", async () => {
		const status = await (await authed("/status")).json();
		expect(status).toMatchObject({ slotId: null, hasSlot: false, candidateCount: 0, nextTrackReady: false });
	});
});
