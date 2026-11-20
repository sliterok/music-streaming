import fs from 'node:fs';
import { statements } from './db.js';
import db from './db.js';

const FILE_PATH = process.argv[2] || 'magnets.txt';

function extractTitle(magnetUri) {
  try {
    const url = new URL(magnetUri);
    const dn = url.searchParams.get('dn');
    if (dn) return decodeURIComponent(dn.replace(/\+/g, ' '));
    const xt = url.searchParams.get('xt') || '';
    return xt.replace('urn:btih:', '') || 'Unknown Release';
  } catch {
    return 'Unknown Release';
  }
}

const rawLines = fs.readFileSync(FILE_PATH, 'utf-8')
  .split(/\r?\n/)
  .map(line => line.trim())
  .filter(line => line.startsWith('magnet:?'));

const insertMany = db.transaction((lines) => {
  let added = 0;
  for (const magnet of lines) {
    const info = statements.insertTorrent.run({
      title: extractTitle(magnet),
      magnet
    });
    if (info.changes > 0) added++;
  }
  return added;
});

const addedCount = insertMany(rawLines);
console.log(`Processed ${rawLines.length} magnets. Added ${addedCount} new releases.`);