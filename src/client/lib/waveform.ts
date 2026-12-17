/** Deterministic pseudo-waveform: every track gets a stable shape seeded by its name. */
export function getHeightsForTrack(seedStr: string | null | undefined, count: number): Float32Array {
	const seedInput = seedStr || "";
	let seed = 5381;
	for (let i = 0; i < seedInput.length; i++) {
		seed = ((seed << 5) + seed + seedInput.charCodeAt(i)) >>> 0;
	}
	const heights = new Float32Array(count);
	for (let i = 0; i < count; i++) {
		const t = i / (count - 1 || 1);
		let envelope: number;
		if (t < 0.12) envelope = 0.3 + (t / 0.12) * 0.35;
		else if (t < 0.4) envelope = 0.65 + 0.3 * Math.sin((t - 0.12) * Math.PI * 3.5);
		else if (t < 0.58) envelope = 0.45 + 0.25 * Math.sin((t - 0.4) * Math.PI * 3.5);
		else if (t < 0.88) envelope = 0.75 + 0.25 * Math.abs(Math.sin((t - 0.58) * Math.PI * 4));
		else envelope = 0.65 * (1 - (t - 0.88) / 0.12);

		const pseudo1 = Math.abs(Math.sin(seed * (i + 1) * 0.137));
		const pseudo2 = Math.abs(Math.cos((seed + i * 17) * 0.253));
		const variation = 0.55 * pseudo1 + 0.45 * pseudo2;
		heights[i] = Math.max(0.12, Math.min(1.0, envelope * 0.65 + variation * 0.45));
	}
	return heights;
}

export const ZOOM_THRESHOLD_SEC = 300;

/** Mixes longer than five minutes scroll under a fixed playhead instead of squeezing. */
export function resolveZoomWindow(duration: number, current: number | null, isPhone: boolean): number {
	if (duration <= ZOOM_THRESHOLD_SEC) return duration;
	if (isPhone) return ZOOM_THRESHOLD_SEC;
	if (!current || current > duration) return duration;
	return Math.max(ZOOM_THRESHOLD_SEC, current);
}
