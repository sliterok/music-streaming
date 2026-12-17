/**
 * Catalog helper: collects every topic URL in a rutracker.org forum section.
 *
 * Bundle it for the browser console with
 *   bun build in-browser/getList.ts --target=browser --outfile=in-browser/getList.js
 * then paste the output into the devtools console on rutracker.org (while
 * signed in) and run `getPages()`. Feed the printed list to getMagnet.ts.
 */
export {};

const FORUM_ID = 1830;
const PAGE_SIZE = 50;

function filterDuplicates<T>(items: Iterable<T>): T[] {
	return [...new Set(items)];
}

async function getPage(offset = 0): Promise<string[]> {
	const res = await fetch(`https://rutracker.org/forum/viewforum.php?f=${FORUM_ID}&start=${offset}`);
	const html = new TextDecoder("windows-1251").decode(await res.arrayBuffer());
	const contentIndex = html.indexOf('id="page_content"');
	const startIndex = html.indexOf("Темы", contentIndex);
	const endIndex = html.indexOf("<!--/page_content-->");
	const table = html.slice(startIndex, endIndex);
	const topicIds = filterDuplicates(Array.from(table.matchAll(/"viewtopic\.php\?t=(\d+)"/g), (m) => m[1]));
	return topicIds.map((id) => `https://rutracker.org/forum/viewtopic.php?t=${id}`);
}

async function getPages(): Promise<string[]> {
	const all: string[] = [];
	let offset = 0;
	let current: string[];
	do {
		current = await getPage(offset);
		all.push(...current);
		offset += PAGE_SIZE;
		await new Promise((resolve) => setTimeout(resolve, 50));
	} while (current.length);
	const unique = filterDuplicates(all);
	console.log(unique);
	return unique;
}

(globalThis as { getPages?: typeof getPages }).getPages = getPages;
