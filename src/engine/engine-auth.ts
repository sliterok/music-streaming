/**
 * Persists a paired headless engine token (`tre_...`) to disk (`0600`) and
 * drives the interactive `--pair` handshake against the VDS.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PairingPollPayload, PairingStartPayload } from "../shared/types.ts";

export interface SavedEngineAuth {
	vdsUrl: string;
	token: string;
	engineId: number;
	deviceName: string;
	userName: string;
	pairedAt: number;
}

export function defaultEngineAuthPath(): string {
	return path.join(os.homedir(), ".torrent-radio", "engine-auth.json");
}

function normalizeUrl(url: string): string {
	return url.trim().replace(/\/+$/, "").toLowerCase();
}

export function loadSavedEngineAuth(vdsUrl: string, filePath = defaultEngineAuthPath()): SavedEngineAuth | null {
	try {
		const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<SavedEngineAuth>;
		if (!raw || typeof raw.token !== "string" || !raw.token.startsWith("tre_")) return null;
		if (typeof raw.vdsUrl !== "string" || normalizeUrl(raw.vdsUrl) !== normalizeUrl(vdsUrl)) return null;
		return {
			vdsUrl: raw.vdsUrl,
			token: raw.token,
			engineId: Number(raw.engineId) || 0,
			deviceName: typeof raw.deviceName === "string" && raw.deviceName ? raw.deviceName : os.hostname(),
			userName: typeof raw.userName === "string" ? raw.userName : "",
			pairedAt: Number(raw.pairedAt) || 0,
		};
	} catch {
		return null;
	}
}

export function saveEngineAuth(record: SavedEngineAuth, filePath = defaultEngineAuthPath()): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 });
	try {
		fs.chmodSync(tmp, 0o600);
	} catch {}
	fs.renameSync(tmp, filePath);
}

export function clearSavedEngineAuth(filePath = defaultEngineAuthPath()): boolean {
	try {
		fs.unlinkSync(filePath);
		return true;
	} catch {
		return false;
	}
}

export async function runHeadlessPairing(options: {
	vdsUrl: string;
	deviceName: string;
	authPath?: string;
	pollIntervalMs?: number;
	onPrompt?: (started: PairingStartPayload) => void;
}): Promise<SavedEngineAuth> {
	const base = options.vdsUrl.replace(/\/+$/, "");
	const startRes = await fetch(`${base}/api/pair/start`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ deviceName: options.deviceName }),
	});
	if (!startRes.ok) {
		throw new Error(`Could not start pairing with ${base} (HTTP ${startRes.status})`);
	}
	const started = (await startRes.json()) as PairingStartPayload;
	options.onPrompt?.(started);

	const pollMs = Math.max(250, options.pollIntervalMs ?? 2000);
	const pollUrl = `${base}/api/pair/poll?code=${encodeURIComponent(started.code)}&secret=${encodeURIComponent(started.pollSecret)}`;

	while (Date.now() < started.expiresAt + 5000) {
		await new Promise((resolve) => setTimeout(resolve, pollMs));
		const res = await fetch(pollUrl);
		if (!res.ok) continue;
		const payload = (await res.json()) as PairingPollPayload;
		if (payload.status === "pending") continue;
		if (payload.status === "denied") {
			throw new Error("Pairing request was declined.");
		}
		if (payload.status !== "approved") {
			throw new Error("Pairing code expired. Run with --pair to generate a new link.");
		}
		const saved: SavedEngineAuth = {
			vdsUrl: base,
			token: payload.engineToken,
			engineId: payload.engineId,
			deviceName: payload.deviceName || options.deviceName,
			userName: payload.userName || "",
			pairedAt: Date.now(),
		};
		saveEngineAuth(saved, options.authPath);
		return saved;
	}

	throw new Error("Pairing timed out. Run with --pair to try again.");
}
