import path from "node:path";
import type { LoopMode, ShuffleMode } from "../shared/types.ts";

export const AUDIO_EXTS = new Set([".mp3", ".m4a", ".ogg", ".flac", ".opus", ".wav"]);
export const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
export const MAX_FILE_BYTES = 500 * 1024 * 1024;

export const PUBLIC_UDP_TRACKERS = [
	"udp://tracker.opentrackr.org:1337/announce",
	"udp://open.stealth.si:80/announce",
	"udp://tracker.torrent.eu.org:451/announce",
	"udp://explodie.org:6969/announce",
	"udp://tracker.filemail.com:6969/announce",
	"udp://open.demonii.com:1337/announce",
	"udp://tracker.coppersurfer.tk:6969/announce",
];

export interface NamedFile {
	name: string;
	path?: string;
	length: number;
}

export function isPlayableAudio(file: NamedFile): boolean {
	const ext = path.extname(file.name).toLowerCase();
	return AUDIO_EXTS.has(ext) && file.length > 0 && file.length <= MAX_FILE_BYTES;
}

export function normalizeFilePath(filePath: string | null | undefined): string {
	if (!filePath || typeof filePath !== "string") return "";
	return filePath
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/")
		.replace(/^(?:\.\/|\/)+/, "");
}

export function trackFileKey(file: Pick<NamedFile, "name" | "path">): string {
	return normalizeFilePath(file.path || file.name);
}

export function normalizeDir(filePath: string): string {
	return filePath ? path.dirname(filePath.replace(/\\/g, "/")).replace(/\\/g, "/") : "";
}

export function scoreCoverFile(file: NamedFile, trackDir = ""): number {
	const name = (file.name || "").toLowerCase();
	const rawPath = (file.path || file.name || "").replace(/\\/g, "/").toLowerCase();
	const fileDir = path.posix.dirname(rawPath);
	let score = 0;

	if (trackDir && trackDir !== ".") {
		if (fileDir === trackDir || fileDir.endsWith(`/${trackDir}`) || trackDir.endsWith(`/${fileDir}`)) {
			score += 500;
		} else if (!fileDir || fileDir === ".") {
			score += 100;
		} else {
			score -= 300;
		}
	} else if (!fileDir || fileDir === ".") {
		score += 100;
	}

	const isFront = /front/i.test(name);
	const isBack =
		/\b(back|rear|inlay|inside|tray|spine|booklet|matrix|disc|cd\d*|label|scan)\b/i.test(name) ||
		/back|rear|inlay|inside|tray|spine|booklet/i.test(name);

	if (isFront && !isBack) score += 250;
	if (isBack) score -= 400;

	if (/\bcover\b|_cover\b|-cover\b|\(cover\)/i.test(name) && !isBack) score += 90;
	else if (/cover/i.test(name) && !isBack) score += 45;

	if (/\bfolder\b|_folder\b|-folder\b/i.test(name) && !isBack) score += 80;
	else if (/folder/i.test(name) && !isBack) score += 40;

	if (/\b(album|artwork|art)\b/i.test(name) && !isBack) score += 35;

	if (file.length >= 25 * 1024 && file.length <= 8 * 1024 * 1024) score += 20;
	if (/thumb|mini|small/i.test(name)) score -= 150;

	return score;
}

export function enhanceMagnet(magnet: string): string {
	if (!magnet || typeof magnet !== "string") return magnet;
	let enhanced = magnet;
	for (const tracker of PUBLIC_UDP_TRACKERS) {
		if (!enhanced.includes(encodeURIComponent(tracker))) {
			enhanced += `&tr=${encodeURIComponent(tracker)}`;
		}
	}
	return enhanced;
}

export function cleanFilenameDate(input: string | null | undefined): string {
	if (!input || typeof input !== "string") return input || "";
	let s = input;
	s = s.replace(
		/\s*[\(\[]\s*(?:(?:19\d{2}|20\d{2})[-./_]\d{1,2}(?:[-./_]\d{1,2})?|\d{1,2}[-./_]\d{1,2}[-./_](?:19\d{2}|20\d{2}))\s*[\)\]]/gi,
		"",
	);
	s = s.replace(
		/(?:\s*[-–]\s*|\s+)\b(?:(?:19\d{2}|20\d{2})[-./_]\d{1,2}(?:[-./_]\d{1,2})?|\d{1,2}[-./_]\d{1,2}[-./_](?:19\d{2}|20\d{2}))\b/gi,
		"",
	);
	s = s.replace(/\s*[\(\[]\s*[\)\]]/g, "");
	s = s.replace(/\s*[-–]\s*$/, "");
	return s.trim();
}

export interface ParsedTrackName {
	title: string;
	artist: string;
}

export function parseTrackFilename(filename: string | null | undefined, defaultArtist = ""): ParsedTrackName {
	if (!filename || typeof filename !== "string") {
		return { title: "Unknown Track", artist: defaultArtist || "" };
	}
	let base = path.basename(filename, path.extname(filename));
	base = base.replace(/_/g, " ").trim();
	base = base.replace(/^\s*\d{1,4}\s*[-–.]\s*/, "");
	base = base.replace(/^\s*\d{1,4}\s+/, "");
	base = cleanFilenameDate(base);

	let fallbackArtist = defaultArtist || "";
	if (fallbackArtist.includes(" - ")) {
		const parts = fallbackArtist.split(/\s*[-–]\s*/);
		const first = parts[0]?.trim();
		if (parts.length > 1 && first) fallbackArtist = first;
	}

	const sepMatch = base.match(/^(.+?)\s+[-–]\s+(.+)$/) ?? base.match(/^([^\d].*?)\s*[-–]\s*(.+)$/);
	if (sepMatch) {
		return {
			artist: sepMatch[1]?.trim() || fallbackArtist || "",
			title: sepMatch[2]?.trim() || base,
		};
	}

	const atMatch = base.match(/^(.+?)\s*@\s*(.+)$/);
	if (atMatch) {
		return {
			artist: atMatch[1]?.trim() || fallbackArtist || "",
			title: atMatch[2]?.trim() || base,
		};
	}

	return { artist: fallbackArtist || "", title: base };
}

export interface PickOptions {
	preferredFilename?: string | null;
	currentFilename?: string | null;
	shuffleMode?: ShuffleMode;
	loopMode?: LoopMode;
	avoidFiles?: Set<string>;
	onResetPlayed?: () => void;
	random?: () => number;
}

function sortNaturally<T extends NamedFile>(candidates: T[]): T[] {
	return candidates.sort((a, b) =>
		trackFileKey(a).localeCompare(trackFileKey(b), undefined, { numeric: true, sensitivity: "base" }),
	);
}

export function findTrackIndex<T extends NamedFile>(candidates: T[], target: string | null | undefined): number {
	if (!target || candidates.length === 0) return -1;
	const norm = normalizeFilePath(target);
	if (!norm) return -1;

	const exact = candidates.findIndex((f) => trackFileKey(f) === norm);
	if (exact >= 0) return exact;

	if (norm.includes("/")) {
		const suffix = `/${norm}`;
		const bySuffix = candidates.findIndex((f) => trackFileKey(f).endsWith(suffix));
		if (bySuffix >= 0) return bySuffix;
		return -1;
	}

	return candidates.findIndex((f) => f.name === target || f.name === norm);
}

export function pickTrackFromCandidates<T extends NamedFile>(candidates: T[], options: PickOptions = {}): T | null {
	if (!candidates || candidates.length === 0) return null;
	const random = options.random ?? Math.random;
	const sorted = sortNaturally(candidates);
	const pickRandom = (list: T[]): T | null => list[Math.floor(random() * list.length)] ?? null;

	if (options.preferredFilename) {
		const foundIdx = findTrackIndex(sorted, options.preferredFilename);
		if (foundIdx >= 0) return sorted[foundIdx] ?? null;
	}

	const shuffleMode = options.shuffleMode || "sequential";
	const loopMode = options.loopMode || "off";

	if (shuffleMode === "radio") {
		return pickRandom(sorted);
	}

	if (shuffleMode === "release_shuffle") {
		const avoid = options.avoidFiles;
		let unplayed = sorted;
		if (avoid && avoid.size > 0) {
			const normalizedAvoid = new Set<string>();
			for (const entry of avoid) {
				const norm = normalizeFilePath(entry);
				if (norm) normalizedAvoid.add(norm);
			}
			const allKeys = new Set(sorted.map((f) => trackFileKey(f)));
			unplayed = sorted.filter((f) => {
				const key = trackFileKey(f);
				if (normalizedAvoid.has(key)) return false;
				// Allow legacy bare-basename avoid sets only when that basename isn't itself a root file key.
				if (key !== f.name && normalizedAvoid.has(f.name) && !allKeys.has(f.name)) return false;
				return true;
			});
		}
		if (unplayed.length > 0) return pickRandom(unplayed);
		if (loopMode === "release") {
			options.onResetPlayed?.();
			return pickRandom(sorted);
		}
		return null;
	}

	if (options.currentFilename) {
		const currentIndex = findTrackIndex(sorted, options.currentFilename);
		if (currentIndex >= 0) {
			if (currentIndex + 1 < sorted.length) return sorted[currentIndex + 1] ?? null;
			if (loopMode === "release") return sorted[0] ?? null;
			return null;
		}
	}

	return sorted[0] ?? null;
}

export function sortFileEntries<T extends NamedFile>(files: T[]): T[] {
	return sortNaturally(files);
}
