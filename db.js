import Database from 'better-sqlite3';
import { normalizeGenreList } from './genres.js';

const db = new Database('radio.db');
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS torrents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    magnet TEXT UNIQUE NOT NULL,
    genre TEXT,
    year INTEGER,
    status TEXT DEFAULT 'active', -- 'active', 'dead', 'banned'
    last_played INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_status_played ON torrents(status, last_played);
`);

// Migration: add genre and year columns if upgrading an existing database
const columns = db.pragma('table_info(torrents)').map((c) => c.name);
if (!columns.includes('genre')) {
  db.exec('ALTER TABLE torrents ADD COLUMN genre TEXT');
}
if (!columns.includes('year')) {
  db.exec('ALTER TABLE torrents ADD COLUMN year INTEGER');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_status_genre ON torrents(status, genre)');
db.exec('CREATE INDEX IF NOT EXISTS idx_status_year ON torrents(status, year)');

const rawGenresStmt = db.prepare(`
  SELECT DISTINCT genre FROM torrents
  WHERE status = 'active' AND genre IS NOT NULL AND TRIM(genre) != ''
`);

const distinctYearsStmt = db.prepare(`
  SELECT DISTINCT year FROM torrents
  WHERE status = 'active' AND year IS NOT NULL AND year > 0
  ORDER BY year ASC
`);

// Statement cache for dynamic queries based on genre count and boolean mode
const pickStmtCache = new Map();
const countStmtCache = new Map();

function getPickActiveStmt(genreCount, mode) {
  const normMode = mode === 'AND' ? 'AND' : 'OR';
  const key = `${genreCount}:${normMode}`;
  let stmt = pickStmtCache.get(key);
  if (stmt) return stmt;

  let genreClause = '';
  if (genreCount > 0) {
    const conditions = [];
    for (let i = 0; i < genreCount; i++) {
      conditions.push(
        `instr(',' || replace(lower(genre), ', ', ',') || ',', ',' || lower(@genre_${i}) || ',') > 0`
      );
    }
    genreClause = `AND (${conditions.join(` ${normMode} `)})`;
  }

  const sql = `
    SELECT * FROM torrents
    WHERE status = 'active'
      AND id != @excludeId1
      AND id != @excludeId2
      ${genreClause}
      AND (@yearFrom IS NULL OR (year IS NOT NULL AND year >= @yearFrom))
      AND (@yearTo IS NULL OR (year IS NOT NULL AND year <= @yearTo))
    ORDER BY last_played ASC, RANDOM()
    LIMIT 1
  `;

  stmt = db.prepare(sql);
  pickStmtCache.set(key, stmt);
  return stmt;
}

function getCountMatchingStmt(genreCount, mode) {
  const normMode = mode === 'AND' ? 'AND' : 'OR';
  const key = `${genreCount}:${normMode}`;
  let stmt = countStmtCache.get(key);
  if (stmt) return stmt;

  let genreClause = '';
  if (genreCount > 0) {
    const conditions = [];
    for (let i = 0; i < genreCount; i++) {
      conditions.push(
        `instr(',' || replace(lower(genre), ', ', ',') || ',', ',' || lower(@genre_${i}) || ',') > 0`
      );
    }
    genreClause = `AND (${conditions.join(` ${normMode} `)})`;
  }

  const sql = `
    SELECT COUNT(*) AS count FROM torrents
    WHERE status = 'active'
      ${genreClause}
      AND (@yearFrom IS NULL OR (year IS NOT NULL AND year >= @yearFrom))
      AND (@yearTo IS NULL OR (year IS NOT NULL AND year <= @yearTo))
  `;

  stmt = db.prepare(sql);
  countStmtCache.set(key, stmt);
  return stmt;
}

function normalizeFilterParams(params = {}) {
  let excludeId1 = 0;
  let excludeId2 = 0;
  let rawGenres = [];
  let genreMode = 'OR';
  let yearFrom = null;
  let yearTo = null;

  if (typeof params === 'number') {
    excludeId1 = params;
  } else if (typeof params === 'object' && params !== null) {
    excludeId1 = params.excludeId1 ?? 0;
    excludeId2 = params.excludeId2 ?? 0;

    if (Array.isArray(params.genres)) {
      rawGenres = params.genres;
    } else if (typeof params.genres === 'string' && params.genres.trim()) {
      rawGenres = params.genres.split(/[,/|;]/);
    } else if (params.genre && typeof params.genre === 'string') {
      rawGenres = [params.genre];
    }

    if (String(params.genreMode).toUpperCase() === 'AND') {
      genreMode = 'AND';
    }

    const parseYear = (val) => {
      if (val === null || val === undefined || val === '' || String(val).toLowerCase() === 'all') {
        return null;
      }
      const num = parseInt(val, 10);
      return Number.isInteger(num) && num > 0 ? num : null;
    };

    if (params.yearFrom !== undefined || params.yearTo !== undefined) {
      yearFrom = parseYear(params.yearFrom);
      yearTo = parseYear(params.yearTo);
    } else if (params.year !== undefined) {
      const y = parseYear(params.year);
      yearFrom = y;
      yearTo = y;
    }
  }

  // Deduplicate and trim genres
  const genres = Array.from(
    new Set(
      rawGenres
        .map((g) => (typeof g === 'string' ? g.trim() : ''))
        .filter((g) => g.length > 0 && g.toLowerCase() !== 'all')
    )
  );

  // Normalize range ordering if both provided
  if (yearFrom !== null && yearTo !== null && yearFrom > yearTo) {
    const tmp = yearFrom;
    yearFrom = yearTo;
    yearTo = tmp;
  }

  return { excludeId1, excludeId2, genres, genreMode, yearFrom, yearTo };
}

export const statements = {
  insertTorrent: db.prepare(`
    INSERT INTO torrents (title, magnet, genre, year)
    VALUES (@title, @magnet, @genre, @year)
    ON CONFLICT(magnet) DO UPDATE SET
      title = COALESCE(excluded.title, torrents.title),
      genre = COALESCE(excluded.genre, torrents.genre),
      year = COALESCE(excluded.year, torrents.year)
  `),
  pickRandomActive: {
    get: (params = {}) => {
      const normalized = normalizeFilterParams(params);
      const stmt = getPickActiveStmt(normalized.genres.length, normalized.genreMode);

      const queryParams = {
        excludeId1: normalized.excludeId1,
        excludeId2: normalized.excludeId2,
        yearFrom: normalized.yearFrom,
        yearTo: normalized.yearTo
      };

      for (let i = 0; i < normalized.genres.length; i++) {
        queryParams[`genre_${i}`] = normalized.genres[i];
      }

      return stmt.get(queryParams);
    }
  },
  markPlayed: db.prepare(`
    UPDATE torrents SET last_played = ? WHERE id = ?
  `),
  updateStatus: db.prepare(`
    UPDATE torrents SET status = ? WHERE id = ?
  `),
  updateMetadata: db.prepare(`
    UPDATE torrents SET
      genre = COALESCE(@genre, genre),
      year = COALESCE(@year, year),
      title = COALESCE(@title, title)
    WHERE id = @id
  `),
  countActive: db.prepare(`
    SELECT COUNT(*) AS count FROM torrents WHERE status = 'active'
  `),
  countMatching: {
    get: (params = {}) => {
      const normalized = normalizeFilterParams(params);
      const stmt = getCountMatchingStmt(normalized.genres.length, normalized.genreMode);

      const queryParams = {
        yearFrom: normalized.yearFrom,
        yearTo: normalized.yearTo
      };

      for (let i = 0; i < normalized.genres.length; i++) {
        queryParams[`genre_${i}`] = normalized.genres[i];
      }

      return stmt.get(queryParams);
    }
  },
  getDistinctGenres() {
    const rows = rawGenresStmt.all();
    const set = new Set();
    for (const r of rows) {
      if (!r.genre) continue;
      const list = normalizeGenreList(r.genre);
      for (const g of list) set.add(g);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  },
  getDistinctYears() {
    return distinctYearsStmt.all().map((r) => r.year);
  }
};

export default db;
