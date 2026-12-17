import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";

export function loadEmbeddedNativeAddon(
	name: string,
	payload: { sha256: string; gzipBase64: string },
) {
	if (!payload || !payload.sha256 || !payload.gzipBase64) {
		return null;
	}

	const cacheDir = path.join(
		os.tmpdir(),
		"torrent-radio-native",
		payload.sha256.slice(0, 16),
	);
	const targetPath = path.join(cacheDir, `${name}.node`);

	if (!fs.existsSync(targetPath)) {
		fs.mkdirSync(cacheDir, { recursive: true });
		const binary = zlib.gunzipSync(Buffer.from(payload.gzipBase64, "base64"));
		const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
		fs.writeFileSync(tempPath, binary);
		try {
			fs.renameSync(tempPath, targetPath);
		} catch {
			try {
				fs.unlinkSync(tempPath);
			} catch {}
		}
	}

	const req = createRequire(import.meta.url);
	return req(targetPath);
}
