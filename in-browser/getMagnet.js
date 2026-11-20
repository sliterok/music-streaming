// list = list.map(el => el.split('/').at(-1)).map(el => `https://rutracker.org/forum/viewtopic.php?t=${el}`)

async function getPage(url) {
    const res = await fetch(url)
    const html = await res.text()

    const regex = /href="(magnet:\?xt=urn:btih:[^"]+)"/g;
    const magnets = [...html.matchAll(regex)].map(m => m[1].replace(/&amp;/g, '&'));
    return magnets
}

async function getPages() {
    const allMagnets = []
    for(const link of list) {
        const magnets = await getPage(link)
        allMagnets.push(...magnets)
        
        await new Promise(res => setTimeout(() => res(), 50))
    }
    console.log(allMagnets)
}