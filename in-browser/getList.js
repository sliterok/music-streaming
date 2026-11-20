async function getPage(offset = 0) {
    const res = await fetch(`https://rutracker.org/forum/viewforum.php?f=1830&&start=${offset}`)
    const buffer = await res.arrayBuffer()
    const html = new TextDecoder("windows-1251").decode(buffer)
    const contentIndex = html.indexOf('id="page_content"')
    const startIndex = html.indexOf('Темы', contentIndex)
    const endIndex = html.indexOf('<!--/page_content-->')
    const table = html.slice(startIndex, endIndex)
    const regex = /"viewtopic\.php\?t=(\d+)"/g;
    const matches = filterDuplicates(table.matchAll(regex))
    return matches.map(match => `https://rutracker.org/forum/viewtopic.php?t=${match[1]}`)
}

async function getPages() {
    let offset = 0;
    let allMatches = []
    let currentMatches = []
    do {
        currentMatches = await getPage(offset)
        allMatches.push(...currentMatches)
        offset += 50
        await new Promise(res => setTimeout(() => res(), 50))
    } while (currentMatches.length);
    console.log(filterDuplicates(allMatches))
}

function filterDuplicates(arr) {
    return [...new Set(arr)];
}