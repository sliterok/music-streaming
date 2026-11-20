// list = list.map(el => el.split('/').at(-1)).map(el => `https://rutracker.org/forum/viewtopic.php?t=${el}`)

async function getPage(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP error: ${response.status}`);

    const buffer = await response.arrayBuffer();
    const decoder = new TextDecoder('windows-1251');
    const htmlString = decoder.decode(buffer);

    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlString, 'text/html');

    const topicTitle = doc.querySelector('#topic-title')?.textContent.trim();

    const regex = /href="(magnet:\?xt=urn:btih:[^"]+)"/g;
    const magnets = [...htmlString.matchAll(regex)].map(m => m[1].replace(/&amp;/g, '&'));

    return { topicTitle, magnet: magnets[0] };
}

async function getPages() {
    const allMagnets = []
    for(const link of list) {
        const magnet = await getPage(link)
        if(magnet.topicTitle.startsWith("(")) {
            allMagnets.push(magnet)
        } else {
            console.log('Not pushed', magnet)
        }
        await new Promise(res => setTimeout(() => res(), 50))
    }
    console.log(allMagnets)
}

getPages()