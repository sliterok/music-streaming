import type { AudioFileEntry } from "../../shared/types.ts";

export interface GroupedFile extends AudioFileEntry {
	originalIndex: number;
}

export interface FileGroup {
	folder: string;
	items: GroupedFile[];
}

export function extractFolderYear(folderName: string): number | null {
	if (!folderName) return null;
	const match = folderName.match(/\b(19\d{2}|20\d{2})\b/);
	return match?.[1] ? parseInt(match[1], 10) : null;
}

const naturalCompare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/**
 * Groups a release's audio files by sub-folder (discographies, multi-disc sets),
 * dropping a folder prefix shared by every file and ordering albums by year.
 */
export function groupReleaseFiles(files: AudioFileEntry[]): FileGroup[] {
	if (!files || files.length === 0) return [];
	const normalized = files.map((f, idx) => {
		const rawPath = f.path || f.name || "";
		return { file: { ...f, originalIndex: idx }, parts: rawPath.split(/[\\/]/).filter(Boolean) };
	});

	let prefixCount = 0;
	const first = normalized[0];
	if (first && first.parts.length > 1) {
		const root = first.parts[0];
		if (normalized.every((f) => f.parts[0] === root)) prefixCount = 1;
	}

	const groupsMap = new Map<string, GroupedFile[]>();
	for (const { file, parts } of normalized) {
		const subParts = parts.slice(prefixCount, -1);
		const folder = subParts.length > 0 ? subParts.join(" / ") : "";
		const list = groupsMap.get(folder) ?? [];
		list.push(file);
		groupsMap.set(folder, list);
	}

	const groups: FileGroup[] = Array.from(groupsMap.entries()).map(([folder, items]) => ({
		folder,
		items: items.sort((a, b) => naturalCompare(a.name || "", b.name || "")),
	}));

	groups.sort((a, b) => {
		if (!a.folder) return -1;
		if (!b.folder) return 1;
		const yA = extractFolderYear(a.folder);
		const yB = extractFolderYear(b.folder);
		if (yA !== null && yB !== null && yA !== yB) return yA - yB;
		if (yA !== null && yB === null) return -1;
		if (yA === null && yB !== null) return 1;
		return naturalCompare(a.folder, b.folder);
	});

	return groups;
}

export function fileMatchesName(file: AudioFileEntry, name: string | null | undefined): boolean {
	if (!name) return false;
	return file.name === name || Boolean(file.path && file.path.endsWith(name));
}
