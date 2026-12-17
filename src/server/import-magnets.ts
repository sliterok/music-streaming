import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import db, { statements } from "./db.ts";
import { normalizeGenreString } from "./genres.ts";

export interface ParsedYears {
	year: number | null;
	year_start: number | null;
	year_end: number | null;
}

export interface ParsedMagnetRecord {
	title: string;
	magnet: string;
	genre: string | null;
	year: number | null;
	year_start: number | null;
	year_end: number | null;
}

export function parseYears(rawTitle: string | null | undefined): ParsedYears {
	if (!rawTitle) return { year: null, year_start: null, year_end: null };
	const str = String(rawTitle);

	const range = str.match(
		/[-–—\s\(\[]\b(19[7-9]\d|20[0-3]\d)\s*[-–—/]\s*(19[7-9]\d|20[0-3]\d|\d{2})\b/,
	);
	if (range && range[1] && range[2]) {
		const start = parseInt(range[1], 10);
		let end = parseInt(range[2], 10);
		if (range[2].length === 2) {
			// "1998-03" means 1998–2003: same century unless that would run backwards.
			end += Math.floor(start / 100) * 100;
			if (end < start) end += 100;
		}
		const yMin = Math.min(start, end);
		const yMax = Math.max(start, end);
		return { year: yMin, year_start: yMin, year_end: yMax };
	}

	const single =
		str.match(
			/[-–—\s\(\[]\b(19[7-9]\d|20[0-3]\d)\b(?:\s*[\)\]]|\s*,\s*(?:mp3|flac|lossless|wav|cbr|vbr|\d+\s*kbps)|$)/i,
		) || str.match(/\b(19[7-9]\d|20[0-3]\d)\b/);

	if (single && single[1]) {
		const y = parseInt(single[1], 10);
		return { year: y, year_start: y, year_end: y };
	}

	return { year: null, year_start: null, year_end: null };
}

export function parseTopicTitle(topicTitle: string | null | undefined) {
	if (!topicTitle) {
		return {
			title: "Unknown Release",
			genre: null,
			year: null,
			year_start: null,
			year_end: null,
		};
	}

	let rawGenre: string | null = null;
	let title = String(topicTitle).trim();

	const parenGenre = title.match(/^\s*\(([^)]+)\)/);
	if (parenGenre && parenGenre[1] && !/^\d{4}$/.test(parenGenre[1].trim())) {
		rawGenre = parenGenre[1].trim();
		title = title.slice(parenGenre[0].length).trim();
	} else {
		const bracketGenre = title.match(/^\s*\[([^\]]+)\]/);
		if (
			bracketGenre &&
			bracketGenre[1] &&
			!/^\d{4}$/.test(bracketGenre[1].trim()) &&
			!/^(cd|web|vinyl|flac|mp3|lossless|\d+cd)$/i.test(bracketGenre[1].trim())
		) {
			rawGenre = bracketGenre[1].trim();
			title = title.slice(bracketGenre[0].length).trim();
		}
	}

	title = title.replace(/^(\s*\[(?:cd|web|vinyl|lp|ep|\d+cd)\]\s*)+/i, "").trim();
	const years = parseYears(topicTitle);

	title = title
		.replace(
			/,\s*(?:mp3|flac|lossless|wav|ogg|ape|alac|tracks|\.cue|cbr|vbr|320\s*kbps|\d+\s*kbps).*$/i,
			"",
		)
		.trim();
	title = title
		.replace(/\s*-\s*\b(19[7-9]\d|20[0-3]\d)(?:\s*[-–—/]\s*(?:19[7-9]\d|20[0-3]\d|\d{2}))?\s*$/, "")
		.trim();
	title = title
		.replace(/\s*\[\s*(?:mp3|flac|lossless|vbr|cbr|\d{4}|\d+\s*kbps)[^\]]*\]\s*$/i, "")
		.trim();

	const genre = rawGenre ? normalizeGenreString(rawGenre) : null;

	return {
		title: title || String(topicTitle).trim(),
		genre,
		year: years.year,
		year_start: years.year_start,
		year_end: years.year_end,
	};
}

export function parseMagnet(magnetUri: string): ParsedMagnetRecord {
	try {
		const url = new URL(magnetUri);
		const dn = url.searchParams.get("dn");
		const rawTitle = dn ? decodeURIComponent(dn.replace(/\+/g, " ")) : null;
		const xt = url.searchParams.get("xt") || "";
		const hash = xt.replace("urn:btih:", "") || "Unknown Release";

		const parsed = parseTopicTitle(rawTitle || hash);
		const rawGenre = url.searchParams.get("genre") || parsed.genre;
		const qYear = url.searchParams.get("year");
		const qStart = url.searchParams.get("year_start");
		const qEnd = url.searchParams.get("year_end");

		return {
			title: parsed.title,
			magnet: magnetUri,
			genre: rawGenre ? normalizeGenreString(rawGenre) : null,
			year: (qYear ? parseInt(qYear, 10) : null) || parsed.year,
			year_start: (qStart ? parseInt(qStart, 10) : null) || parsed.year_start,
			year_end: (qEnd ? parseInt(qEnd, 10) : null) || parsed.year_end,
		};
	} catch {
		return {
			title: "Unknown Release",
			magnet: magnetUri,
			genre: null,
			year: null,
			year_start: null,
			year_end: null,
		};
	}
}

export function importMagnetsFromFile(filePath: string): number {
	if (!fs.existsSync(filePath)) {
		console.error(`Input file not found: ${filePath}`);
		process.exit(1);
	}

	console.log(`[Import] Reading releases from: ${filePath}`);
	const rawContent = fs.readFileSync(filePath, "utf-8").trim();
	let items: ParsedMagnetRecord[] = [];

	if (filePath.endsWith(".json") || rawContent.startsWith("[") || rawContent.startsWith("{")) {
		try {
			const parsed = JSON.parse(rawContent) as unknown;
			const list = Array.isArray(parsed) ? parsed : [parsed];

			items = list
				.map((entry): ParsedMagnetRecord | null => {
					if (!entry) return null;
					if (typeof entry === "string") return parseMagnet(entry);
					const obj = entry as Record<string, unknown>;
					const rawTitle = String(obj.topicTitle || obj.title || obj.name || "");
					const parsedTitle = parseTopicTitle(rawTitle);
					const rawGenre = (obj.genre as string | undefined) ?? parsedTitle.genre;
					const magnet = String(obj.magnet || "");

					return {
						title: parsedTitle.title || rawTitle || "Unknown Release",
						magnet,
						genre: rawGenre ? normalizeGenreString(rawGenre) : null,
						year: obj.year ? parseInt(String(obj.year), 10) : parsedTitle.year,
						year_start: obj.year_start
							? parseInt(String(obj.year_start), 10)
							: parsedTitle.year_start,
						year_end: obj.year_end ? parseInt(String(obj.year_end), 10) : parsedTitle.year_end,
					};
				})
				.filter(
					(i): i is ParsedMagnetRecord =>
						Boolean(i && i.magnet && i.magnet.startsWith("magnet:?")),
				);
		} catch (err) {
			console.error("Failed to parse JSON file:", (err as Error).message);
			process.exit(1);
		}
	} else {
		items = rawContent
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.startsWith("magnet:?"))
			.map(parseMagnet);
	}

	if (items.length === 0) {
		console.warn("No valid magnet records found to import.");
		return 0;
	}

	const insertMany = db.transaction((records: ParsedMagnetRecord[]) => {
		let saved = 0;
		for (const item of records) {
			const info = statements.insertTorrent.run({
				title: item.title,
				magnet: item.magnet,
				genre: item.genre ?? null,
				year: item.year ?? null,
				year_start: item.year_start ?? item.year ?? null,
				year_end: item.year_end ?? item.year ?? null,
			});
			if (info.changes > 0) saved++;
		}
		return saved;
	});

	const count = insertMany(items);
	console.log(
		`[Import Complete] Processed ${items.length} records. Saved/updated ${count} releases.`,
	);

	const genres = statements.getDistinctGenres();
	const years = statements.getDistinctYears();
	console.log(
		`[Database Summary] ${genres.length} unique genres, ${years.length} unique years active.`,
	);
	return count;
}

function resolveInputFile(): string {
	if (process.argv[2]) return process.argv[2];
	const candidates = [
		"in-browser/magnets.json",
		"magnets.json",
		"releases.json",
		"in-browser/releases.json",
		"magnets.txt",
	];
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return "magnets.txt";
}

const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedFile && currentFile.toLowerCase() === invokedFile.toLowerCase()) {
	importMagnetsFromFile(resolveInputFile());
}
