export function formatTime(sec: number | null | undefined): string {
	if (!sec || !Number.isFinite(sec) || sec < 0) return "00:00";
	const m = Math.floor(sec / 60);
	const s = Math.floor(sec % 60);
	return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatTimeAgo(ts: number): string {
	const diffSec = Math.floor((Date.now() - ts) / 1000);
	if (diffSec < 60) return "Just now";
	const m = Math.floor(diffSec / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h ago`;
	return `${Math.floor(h / 24)}d ago`;
}

export function formatBytes(bytes: number | null | undefined): string {
	const value = Number(bytes) || 0;
	if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
	if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
	if (value >= 1024) return `${Math.round(value / 1024)} KB`;
	return `${value} B`;
}

export function formatSpeed(bytesPerSec: number | null | undefined): string {
	return `${((Number(bytesPerSec) || 0) / 1024).toFixed(1)} KB/s`;
}

export function formatRate(bytesPerSec: number | null | undefined): string {
	const value = Number(bytesPerSec) || 0;
	if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB/s`;
	return `${(value / 1024).toFixed(1)} KB/s`;
}

export function formatDuration(totalSec: number): string {
	const sec = Math.max(0, Math.floor(totalSec));
	const h = Math.floor(sec / 3600);
	const m = Math.floor((sec % 3600) / 60);
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${sec % 60}s`;
	return `${sec}s`;
}

/** "1997", "1995–2002" or the fallback when no year is known. */
export function formatYearRange(
	start: number | null | undefined,
	end: number | null | undefined,
	fallback = "—",
): string {
	if (!start) return fallback;
	return !end || start === end ? String(start) : `${start}–${end}`;
}

export function computeHueFromString(str: string | null | undefined): number {
	let hash = 2166136261;
	const input = str || "";
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return Math.abs(hash) % 360;
}

export function formatReleaseCountBadge(total: number): string {
	return `${(total / 1000).toFixed(1)}k`;
}
