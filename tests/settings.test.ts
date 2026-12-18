import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { clearSavedEngineAuth, loadSavedEngineAuth, saveEngineAuth } from "../src/engine/engine-auth.ts";
import {
	MAX_SEED_BYTES,
	MAX_SEED_FILES,
	MIN_SEED_BYTES,
	SettingsStore,
	sanitizeSeedingConfig,
} from "../src/engine/settings-store.ts";
import { DEFAULT_SEEDING_CONFIG } from "../src/shared/types.ts";

describe("seeding settings", () => {
	test("seeding is disabled by default", () => {
		expect(DEFAULT_SEEDING_CONFIG.mode).toBe("disabled");
		expect(new SettingsStore(null).get().seeding.mode).toBe("disabled");
	});

	test("input is clamped to safe bounds", () => {
		expect(sanitizeSeedingConfig({ mode: "last_n", maxFiles: 10_000 }).maxFiles).toBe(MAX_SEED_FILES);
		expect(sanitizeSeedingConfig({ mode: "last_n", maxFiles: -3 }).maxFiles).toBe(1);
		expect(sanitizeSeedingConfig({ mode: "max_bytes", maxBytes: 1 }).maxBytes).toBe(MIN_SEED_BYTES);
		expect(sanitizeSeedingConfig({ mode: "max_bytes", maxBytes: Number.MAX_SAFE_INTEGER }).maxBytes).toBe(MAX_SEED_BYTES);
		expect(sanitizeSeedingConfig({ mode: "everything" }).mode).toBe("disabled");
	});

	test("settings persist atomically across instances", () => {
		const file = path.join(process.env.TEST_TMP_DIR || ".", "settings", "engine-settings.json");
		const store = new SettingsStore(file);
		store.update({ seeding: { mode: "max_bytes", maxFiles: 10, maxBytes: 2 * 1024 * 1024 * 1024 } });
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".tmp"))).toEqual([]);
		expect(new SettingsStore(file).get().seeding).toEqual({ mode: "max_bytes", maxFiles: 10, maxBytes: 2 * 1024 * 1024 * 1024 });
	});

	test("a corrupt settings file falls back to defaults", () => {
		const file = path.join(process.env.TEST_TMP_DIR || ".", "settings", "corrupt.json");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "{not json");
		expect(new SettingsStore(file).get().seeding).toEqual(DEFAULT_SEEDING_CONFIG);
	});

	test("paired headless engine tokens persist per VDS origin and clear cleanly", () => {
		const file = path.join(process.env.TEST_TMP_DIR || ".", "settings", "engine-auth.json");
		saveEngineAuth(
			{
				vdsUrl: "https://radio.example.com",
				token: "tre_abcdefghijklmnopqrstuvwxyz0123456789",
				engineId: 7,
				deviceName: "Home Linux",
				userName: "alice",
				pairedAt: 1700000000000,
			},
			file,
		);
		expect(loadSavedEngineAuth("https://radio.example.com/", file)).toMatchObject({
			engineId: 7,
			deviceName: "Home Linux",
			userName: "alice",
		});
		expect(loadSavedEngineAuth("https://other.example.com", file)).toBeNull();
		expect(clearSavedEngineAuth(file)).toBe(true);
		expect(loadSavedEngineAuth("https://radio.example.com", file)).toBeNull();
	});
});
