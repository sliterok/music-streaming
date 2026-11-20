/**
 * Comprehensive genre normalization dictionary for electronic & hardcore music.
 */
export const CANON_GENRE_MAP = {
  // Hardcore & subgenres
  'hardcore': 'Hardcore',
  'hard core': 'Hardcore',
  'hardcorer': 'Hardcore',
  'hardcore techno': 'Hardcore Techno',
  'hardcore gabber': ['Hardcore', 'Gabber'],
  'hardcore breaks': ['Hardcore', 'Breakbeat'],
  'hardcore dance': ['Hardcore', 'Hard Dance'],
  'digital hardcore': 'Digital Hardcore',
  'industrial hardcore': 'Industrial Hardcore',
  'oldschool hardcore': 'Oldschool Hardcore',
  'old school hardcore': 'Oldschool Hardcore',
  'oldschool': 'Oldschool Hardcore',
  'old school': 'Oldschool Hardcore',
  'oldskool': 'Oldschool Hardcore',
  'early hardcore': 'Early Hardcore',
  'early harcore': 'Early Hardcore',
  'newstyle hardcore': 'Newstyle Hardcore',
  'mainstream hardcore': 'Mainstream Hardcore',
  'mainstream': 'Mainstream Hardcore',
  'uptempo hardcore': 'Uptempo Hardcore',
  'uptempo': 'Uptempo Hardcore',
  'russian hardcore': 'Russian Hardcore',
  'russian old scool hardcore': 'Russian Hardcore',
  'russian happy hardcore': 'Russian Hardcore',
  'russian old school hardcore': 'Russian Hardcore',
  'italian hardcore': 'Italian Hardcore',
  'freeform hardcore': 'Freeform Hardcore',
  'freeform': 'Freeform Hardcore',
  'freeform uk hardcore': 'Freeform Hardcore',

  // Happy Hardcore & UK Hardcore
  'happy hardcore': 'Happy Hardcore',
  'happyhardcore': 'Happy Hardcore',
  'happy hard core': 'Happy Hardcore',
  'happy hardkore': 'Happy Hardcore',
  'happy hardore': 'Happy Hardcore',
  'happy': 'Happy Hardcore',
  'uk hardcore': 'UK Hardcore',
  'uk happy hardcore': 'UK Hardcore',
  'uk': 'UK Hardcore',
  'powerstomp': 'Powerstomp',

  // Gabber
  'gabber': 'Gabber',
  'gabba': 'Gabber',
  'gabber.': 'Gabber',

  // Frenchcore
  'frenchcore': 'Frenchcore',
  'french core': 'Frenchcore',

  // Speedcore, Terror, Extratone
  'speedcore': 'Speedcore',
  'speedcorel': 'Speedcore',
  'happy speedcore': 'Speedcore',
  'xtreme speedcore': 'Speedcore',
  'terror': 'Terror',
  'terror.': 'Terror',
  'xtreme terror': 'Terror',
  'terrorcore': 'Terrorcore',
  'splittercore': 'Splittercore',
  'extratone': 'Extratone',
  'darkcore': 'Darkcore',
  'doomcore': 'Doomcore',

  // Hardstyle
  'hardstyle': 'Hardstyle',
  'hard style': 'Hardstyle',
  'hardstyle hardcore': ['Hardstyle', 'Hardcore'],
  'hardstyle-darkstyle': 'Hardstyle',
  'darkstyle': 'Hardstyle',
  'raw hardstyle': 'Raw Hardstyle',
  'rawphoric': 'Raw Hardstyle',
  'euphoric hardstyle': 'Euphoric Hardstyle',
  'early hardstyle': 'Early Hardstyle',
  'subground': 'Subground',

  // Jumpstyle & Tekstyle
  'jumpstyle': 'Jumpstyle',
  'jumstyle': 'Jumpstyle',
  'jump': 'Jumpstyle',
  'hardjump': 'Jumpstyle',
  'tekstyle': 'Tekstyle',
  'hardtek': 'Tekstyle',
  'tek': 'Tekstyle',

  // Breakcore, Breakbeat, Jungle, D&B
  'breakcore': 'Breakcore',
  'брэйк-кор': 'Breakcore',
  'breakbeat': 'Breakbeat',
  'breaks': 'Breakbeat',
  'breaknoise': 'Breaknoise',
  'crossbreed': 'Crossbreed',
  'darkstep crossbreed': 'Crossbreed',
  'drum & bass': 'Drum & Bass',
  'drum and bass': 'Drum & Bass',
  'drum n bass': 'Drum & Bass',
  "drum'n'bass": 'Drum & Bass',
  'drum&bass': 'Drum & Bass',
  "d'n'b": 'Drum & Bass',
  'dnb': 'Drum & Bass',
  'drum': 'Drum & Bass',
  'jungle': 'Jungle',
  'liquid funk': 'Liquid Funk',

  // Techno, Hard Techno, Schranz
  'techno': 'Techno',
  'techo': 'Techno',
  'hard techno': 'Hard Techno',
  'hardtechno': 'Hard Techno',
  'hard tecnho': 'Hard Techno',
  'schranz': 'Schranz',
  'hardbass': 'Hardbass',
  'acid': 'Acid',
  'acid techno': 'Acid Techno',

  // Trance & Hard Trance
  'trance': 'Trance',
  'tance': 'Trance',
  'hard trance': 'Hard Trance',
  'hardtrance': 'Hard Trance',
  'hard-trance': 'Hard Trance',
  'hard trance freeform hardcore': ['Hard Trance', 'Freeform Hardcore'],
  'freeform hard trance hardcore': ['Hard Trance', 'Freeform Hardcore'],
  'trancecore': 'Trancecore',
  'progressive trance': 'Progressive Trance',
  'progressivetrance': 'Progressive Trance',
  'psy trance': 'Psy-Trance',
  'psy-trance': 'Psy-Trance',
  'goa trance': 'Goa Trance',
  'dream trance': 'Dream Trance',
  'vocal trance': 'Vocal Trance',

  // House, Hard House, Euro House
  'hard house': 'Hard House',
  'hardhouse': 'Hard House',
  'hard dance': 'Hard Dance',
  'harddance': 'Hard Dance',
  'euro house': 'Euro House',
  'euro-house': 'Euro House',
  'eurohouse': 'Euro House',
  'eurodance': 'Eurodance',
  'europop': 'Europop',
  'house': 'House',
  'electro house': 'Electro House',
  'pumping house': 'Pumping House',
  'pumping': 'Pumping House',
  'acid house': 'Acid House',
  'electro': 'Electro',

  // Rave
  'rave': 'Rave',
  'hardrave': 'Rave',
  'early rave': 'Early Rave',

  // J-Core & Japanese
  'j-core': 'J-Core',
  'jcore': 'J-Core',
  'j-pop': 'J-Pop',
  'jtechno': 'J-Techno',
  'touhou': 'Touhou',
  'touhou arrange': 'Touhou',
  'doujin': 'Doujin',

  // Makina, Donk, Dancecore
  'makina': 'Makina',
  'mak': 'Makina',
  'donk': 'Donk',
  'dancecore': 'Dancecore',
  'dance': 'Dance',

  // Industrial & Noise
  'industrial': 'Industrial',
  'noise': 'Noise',
  'noisecore': 'Noisecore',
  'noizecore': 'Noisecore',

  // Dubstep, Bass, Chillstep
  'dubstep': 'Dubstep',
  'dubstyle': 'Dubstyle',
  'bass': 'Bass Music',
  'bass music': 'Bass Music',
  'chillstep': 'Chillstep',
  'deathchant': 'Deathchant',

  // Ambient, IDM, Experimental
  'idm': 'IDM',
  'ambient': 'Ambient',
  'dark ambient': 'Dark Ambient',
  'experimental': 'Experimental',
  'экспериментальная': 'Experimental',
  'abstract': 'Abstract',
  'chiptune': 'Chiptune',
  'electronic': 'Electronic',

  // Metal, Grindcore, Punk
  'metal': 'Metal',
  'heavy metal': 'Heavy Metal',
  'death metal': 'Death Metal',
  'black metal': 'Black Metal',
  'metalcore': 'Metalcore',
  'cybergrind': 'Cybergrind',
  'грайндкор': 'Grindcore',
  'grindcore': 'Grindcore',
  'punk': 'Punk',

  // Hip-Hop, Trap, Synth
  'hip hop': 'Hip-Hop',
  'hip-hop': 'Hip-Hop',
  'trip-hop': 'Trip-Hop',
  'trap': 'Trap',
  'synth-pop': 'Synth-Pop',
  'soundtrack': 'Soundtrack'
};

const IGNORED_GENRE_TOKENS = new Set([
  'cd', 'web', 'vinyl', 'lp', 'ep', 'mp3', 'flac', 'lossless', 'h', 'va', '2cd', '3cd', 'dvd', 'tracks', 'cue'
]);

/**
 * Normalizes any raw genre string into an array of clean canonical genres.
 * Handles messy separators, casing, typos, and format tags.
 *
 * @param {string} rawGenre
 * @returns {string[]} Sorted unique array of canonical genre names
 */
export function normalizeGenreList(rawGenre) {
  if (!rawGenre || typeof rawGenre !== 'string') return [];

  // Strip wrapping parentheses/brackets e.g. "(Hardcore, Gabber)"
  let str = rawGenre.replace(/^[\(\[]+|[\)\]]+$/g, '').trim();

  // Protect "Drum & Bass" and variants from splitting on & or and
  str = str.replace(/drum\s*(?:&|and|n|\'n\')\s*bass/gi, '__DNB__');
  str = str.replace(/\bd\'?n\'?b\b/gi, '__DNB__');

  // Replace delimiters with commas: / \ ; | + or standalone ' & ' / ' and ' / ' - ' between words
  str = str.replace(/\s*[\/\\]\s*/g, ',');
  str = str.replace(/\s*;\s*/g, ',');
  str = str.replace(/\s*\|\s*/g, ',');
  str = str.replace(/\s+&\s+/g, ',');
  str = str.replace(/\s+and\s+/gi, ',');
  str = str.replace(/\s*-\s+(?=[a-zA-Zа-яА-Я])/g, ',');

  const rawTokens = str
    .split(',')
    .map((s) => s.trim().replace(/^[\(\[]+|[\)\]\.]+/g, '').trim())
    .filter(Boolean);

  const normalizedSet = new Set();

  for (const token of rawTokens) {
    if (token === '__DNB__') {
      normalizedSet.add('Drum & Bass');
      continue;
    }

    const lower = token.toLowerCase();
    if (IGNORED_GENRE_TOKENS.has(lower)) continue;

    // Check canon map
    if (CANON_GENRE_MAP[lower]) {
      const mapped = CANON_GENRE_MAP[lower];
      if (Array.isArray(mapped)) {
        for (const item of mapped) normalizedSet.add(item);
      } else {
        normalizedSet.add(mapped);
      }
    } else {
      // Clean title case fallback
      const clean = token
        .replace(/\b([a-z])/g, (c) => c.toUpperCase())
        .trim();
      if (clean.length > 1) {
        normalizedSet.add(clean);
      }
    }
  }

  return Array.from(normalizedSet).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' })
  );
}

/**
 * Normalizes a genre string and joins it into a standardized comma-separated string.
 * @param {string} rawGenre
 * @returns {string|null}
 */
export function normalizeGenreString(rawGenre) {
  const list = normalizeGenreList(rawGenre);
  return list.length > 0 ? list.join(', ') : null;
}
