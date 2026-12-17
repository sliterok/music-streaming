import type { TrayStats } from "../shared/types.ts";

export function formatRate(bytesPerSec: number): string {
	const value = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;
	if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB/s`;
	return `${Math.round(value / 1024)} KB/s`;
}

/** One-line uplink/downlink and swarm summary shown as the first tray menu item. */
export function formatTrayStats(stats: TrayStats): string {
	const base = `↑ ${formatRate(stats.uploadSpeed)}  ↓ ${formatRate(stats.downloadSpeed)}  ·  ${stats.peers} peers / ${stats.seeds} seeds`;
	return stats.slaves > 0 ? `${base}  ·  ${stats.slaves} remote` : base;
}
