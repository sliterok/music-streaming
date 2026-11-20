import fs from 'node:fs';
import path from 'node:path';
import { statements } from './db.js';
import db from './db.js';

function resolveInputFile() {
  if (process.argv[2]) return process.argv[2];

  const candidates = [
    'magnets.json',
    'releases.json',
    'in-browser/releases.json',
    'in-browser/magnets.json',
    'magnets.txt'
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  return 'magnets.txt';
}

const FILE_PATH = resolveInputFile();

if (!fs.existsSync(FILE_PATH)) {
  console.error(`Input file not found: ${FILE_PATH}`);
  process.exit(1);
}

console.log(`[Import] Reading releases from: ${FILE_PATH}`);

export function parseTopicTitle(topicTitle) {
  if (!topicTitle) {
    return { title: 'Unknown Release', genre: null, year: null };
  }

  let genre = null;
  let year = null;
  let title = String(topicTitle).trim();

  // 1. Extract Genre from leading parenthesis e.g. "(Hardcore, Gabber)" or brackets "[Industrial]"
  const parenGenre = title.match(/^\s*\(([^)]+)\)/);
  if (parenGenre && !/^\d{4}$/.test(parenGenre[1].trim())) {
    genre = parenGenre[1].trim();
    title = title.slice(parenGenre[0].length).trim();
  } else {
    const bracketGenre = title.match(/^\s*\[([^\]]+)\]/);
    if (bracketGenre && !/^\d{4}$/.test(bracketGenre[1].trim()) && !/^(cd|web|vinyl|flac|mp3|lossless|\d+cd)$/i.test(bracketGenre[1].trim())) {
      genre = bracketGenre[1].trim();
      title = title.slice(bracketGenre[0].length).trim();
    }
  }

  // 2. Strip leading format tags like "[CD]", "[WEB]", "[Vinyl]"
  title = title.replace(/^(\s*\[(?:cd|web|vinyl|lp|ep|\d+cd)\]\s*)+/i, '').trim();

  // 3. Extract Year (4 digits, 1970-2035)
  const yearPattern = title.match(/[-–—\s\(\[]\b(19[7-9]\d|20[0-3]\d)\b(?:\s*[\)\]]|\s*,\s*(?:mp3|flac|lossless|wav|cbr|vbr|\d+\s*kbps)|$)/i)
    || title.match(/\b(19[7-9]\d|20[0-3]\d)\b/);

  if (yearPattern) {
    year = parseInt(yearPattern[1], 10);
  }

  // 4. Clean trailing format descriptors e.g. ", MP3, 320 kbps", ", FLAC (tracks)..."
  title = title.replace(/,\s*(?:mp3|flac|lossless|wav|ogg|ape|alac|tracks|\.cue|cbr|vbr|320\s*kbps|\d+\s*kbps).*$/i, '').trim();

  // 5. Clean trailing standalone "- YYYY" if preceded by release name
  title = title.replace(/\s*-\s*\b(19[7-9]\d|20[0-3]\d)\b\s*$/, '').trim();

  // 6. Clean bracketed format/year trailers like "[2004, MP3...]" or "[320 kbps]"
  title = title.replace(/\s*\[\s*(?:mp3|flac|lossless|vbr|cbr|\d{4}|\d+\s*kbps)[^\]]*\]\s*$/i, '').trim();

  return {
    title: title || String(topicTitle).trim(),
    genre,
    year
  };
}

function parseMagnet(magnetUri) {
  try {
    const url = new URL(magnetUri);
    const dn = url.searchParams.get('dn');
    const rawTitle = dn ? decodeURIComponent(dn.replace(/\+/g, ' ')) : null;
    const xt = url.searchParams.get('xt') || '';
    const hash = xt.replace('urn:btih:', '') || 'Unknown Release';

    const parsed = parseTopicTitle(rawTitle || hash);

    return {
      title: parsed.title,
      magnet: magnetUri,
      genre: url.searchParams.get('genre') || parsed.genre,
      year: parseInt(url.searchParams.get('year'), 10) || parsed.year
    };
  } catch {
    return {
      title: 'Unknown Release',
      magnet: magnetUri,
      genre: null,
      year: null
    };
  }
}

const rawContent = fs.readFileSync(FILE_PATH, 'utf-8').trim();
let items = [];

if (FILE_PATH.endsWith('.json') || rawContent.startsWith('[') || rawContent.startsWith('{')) {
  try {
    const parsed = JSON.parse(rawContent);
    const list = Array.isArray(parsed) ? parsed : [parsed];

    items = list
      .map((entry) => {
        if (!entry) return null;
        if (typeof entry === 'string') return parseMagnet(entry);

        // Handles { topicTitle, magnet } from in-browser/getMagnet.js directly
        const rawTitle = entry.topicTitle || entry.title || entry.name || '';
        const parsed = parseTopicTitle(rawTitle);

        return {
          title: parsed.title || rawTitle || 'Unknown Release',
          magnet: entry.magnet,
          genre: entry.genre ?? parsed.genre,
          year: entry.year ? parseInt(entry.year, 10) : parsed.year
        };
      })
      .filter((i) => i && i.magnet && i.magnet.startsWith('magnet:?'));
  } catch (err) {
    console.error('Failed to parse JSON file:', err.message);
    process.exit(1);
  }
} else {
  items = rawContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('magnet:?'))
    .map(parseMagnet);
}

if (items.length === 0) {
  console.warn('No valid magnet records found to import.');
  process.exit(0);
}

const insertMany = db.transaction((records) => {
  let saved = 0;
  for (const item of records) {
    const info = statements.insertTorrent.run({
      title: item.title,
      magnet: item.magnet,
      genre: item.genre ?? null,
      year: item.year ?? null
    });
    if (info.changes > 0) saved++;
  }
  return saved;
});

const count = insertMany(items);
console.log(`[Import Complete] Processed ${items.length} records. Saved/updated ${count} releases.`);

// Summary of genres and years in database
const genres = statements.getDistinctGenres();
const years = statements.getDistinctYears();
console.log(`[Database Summary] ${genres.length} unique genres, ${years.length} unique years active.`);
