import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	DEFAULT_SEEDING_CONFIG,
	SEEDING_MODES,
	type SeedingConfig,
	type SeedingMode,
} from "../shared/types.ts";

export const MIN_SEED_FILES = 1;
export const MAX_SEED_FILES = 500;
export const MIN_SEED_BYTES = 16 * 1024 * 1024;
export const MAX_SEED_BYTES = 64 * 1024 * 1024 * 1024;

export interface EngineSettings {
	seeding: SeedingConfig;
}

export function defaultSettingsPath(): string {
	return path.join(os.homedir(), ".torrent-radio", "engine-settings.json");
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	const num = Math.round(Number(value));
	if (!Number.isFinite(num)) return fallback;
	return Math.min(max, Math.max(min, num));
}

export function sanitizeSeedingConfig(input: unknown, base: SeedingConfig = DEFAULT_SEEDING_CONFIG): SeedingConfig {
	const raw = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
	const mode: SeedingMode = SEEDING_MODES.includes(raw.mode as SeedingMode)
		? (raw.mode as SeedingMode)
		: base.mode;
	return {
		mode,
		maxFiles: clampInt(raw.maxFiles ?? base.maxFiles, MIN_SEED_FILES, MAX_SEED_FILES, base.maxFiles),
		maxBytes: clampInt(raw.maxBytes ?? base.maxBytes, MIN_SEED_BYTES, MAX_SEED_BYTES, base.maxBytes),
	};
}

/** Persists engine preferences as a small JSON file next to the app data. */
export class SettingsStore {
	private readonly filePath: string | null;
	private settings: EngineSettings;

	constructor(filePath: string | null) {
		this.filePath = filePath;
		this.settings = { seeding: { ...DEFAULT_SEEDING_CONFIG } };
		this.load();
	}

	private load() {
		if (!this.filePath) return;
		try {
			const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<EngineSettings>;
			this.settings = { seeding: sanitizeSeedingConfig(raw.seeding) };
		} catch {
			// Missing or unreadable settings fall back to defaults.
		}
	}

	get(): EngineSettings {
		return { seeding: { ...this.settings.seeding } };
	}

	update(next: EngineSettings) {
		this.settings = { seeding: sanitizeSeedingConfig(next.seeding) };
		if (!this.filePath) return;
		try {
			fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
			const tmp = `${this.filePath}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), "utf8");
			fs.renameSync(tmp, this.filePath);
		} catch (err) {
			console.warn("[Engine Settings] Could not persist settings:", (err as Error).message);
		}
	}
}
