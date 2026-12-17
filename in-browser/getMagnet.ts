/**
 * Catalog helper: resolves topic URLs (from getList.ts) to `{ topicTitle, magnet }`
 * records for `pnpm import`.
 *
 * Bundle it with
 *   bun build in-browser/getMagnet.ts --target=browser --outfile=in-browser/getMagnet.js
 * paste it into the devtools console on rutracker.org, then run
 *   getMagnets(["https://rutracker.org/forum/viewtopic.php?t=…", …])
 * and save the printed array as JSON next to the importer.
 */
export {};

interface TopicMagnet {
	topicTitle: string;
	magnet: string;
}

async function getTopic(url: string): Promise<{ topicTitle: string | undefined; magnet: string | undefined }> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`HTTP error: ${response.status}`);
	const html = new TextDecoder("windows-1251").decode(await response.arrayBuffer());
	const doc = new DOMParser().parseFromString(html, "text/html");
	const topicTitle = doc.querySelector("#topic-title")?.textContent?.trim();
	const magnets = Array.from(html.matchAll(/href="(magnet:\?xt=urn:btih:[^"]+)"/g), (m) => (m[1] ?? "").replace(/&amp;/g, "&"));
	return { topicTitle, magnet: magnets[0] };
}

async function getMagnets(list: string[]): Promise<TopicMagnet[]> {
	const all: TopicMagnet[] = [];
	for (const link of list) {
		const topic = await getTopic(link);
		// Release topics start with the "(Genre)" prefix the importer parses.
		if (topic.topicTitle?.startsWith("(") && topic.magnet) {
			all.push({ topicTitle: topic.topicTitle, magnet: topic.magnet });
		} else {
			console.log("Not pushed", topic);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	console.log(all);
	return all;
}

(globalThis as { getMagnets?: typeof getMagnets }).getMagnets = getMagnets;
