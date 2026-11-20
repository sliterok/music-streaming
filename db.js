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
    year_start INTEGER,
    year_end INTEGER,
    is_favorite INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active', -- 'active', 'dead', 'banned'
    last_played INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_status_played ON torrents(status, last_played);
  CREATE INDEX IF NOT EXISTS idx_status_genre ON torrents(status, genre);
  CREATE INDEX IF NOT EXISTS idx_status_year ON torrents(status, year);

  CREATE TABLE IF NOT EXISTS play_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    torrent_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    genre TEXT,
    year_start INTEGER,
    year_end INTEGER,
    played_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_history_played ON play_history(played_at DESC);

  CREATE TABLE IF NOT EXISTS favorites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL, -- 'release' or 'track'
    torrent_id INTEGER,
    title TEXT NOT NULL,
    filename TEXT,
    genre TEXT,
    year_start INTEGER,
    year_end INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE(type, torrent_id, filename)
  );
  CREATE INDEX IF NOT EXISTS idx_fav_type ON favorites(type, torrent_id);
`);

// Migration: add columns if upgrading an existing database
const columns = db.pragma('table_info(torrents)').map((c) => c.name);
if (!columns.includes('genre')) {
  db.exec('ALTER TABLE torrents ADD COLUMN genre TEXT');
}
if (!columns.includes('year')) {
  db.exec('ALTER TABLE torrents ADD COLUMN year INTEGER');
}
if (!columns.includes('year_start')) {
  db.exec('ALTER TABLE torrents ADD COLUMN year_start INTEGER');
  db.exec('UPDATE torrents SET year_start = year WHERE year_start IS NULL AND year IS NOT NULL');
}
if (!columns.includes('year_end')) {
  db.exec('ALTER TABLE torrents ADD COLUMN year_end INTEGER');
  db.exec('UPDATE torrents SET year_end = year WHERE year_end IS NULL AND year IS NOT NULL');
}
if (!columns.includes('is_favorite')) {
  db.exec('ALTER TABLE torrents ADD COLUMN is_favorite INTEGER DEFAULT 0');
}
if (!columns.includes('file_list')) {
  db.exec('ALTER TABLE torrents ADD COLUMN file_list TEXT');
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_status_year_start ON torrents(status, year_start);
  CREATE INDEX IF NOT EXISTS idx_status_year_end ON torrents(status, year_end);
`);

const rawGenresStmt = db.prepare(`
  SELECT DISTINCT genre FROM torrents
  WHERE status = 'active' AND genre IS NOT NULL AND TRIM(genre) != ''
`);

const distinctYearsStmt = db.prepare(`
  SELECT DISTINCT year_start AS year FROM torrents WHERE status = 'active' AND year_start IS NOT NULL AND year_start > 0
  UNION
  SELECT DISTINCT year_end AS year FROM torrents WHERE status = 'active' AND year_end IS NOT NULL AND year_end > 0
  ORDER BY year ASC
`);

// Statement caches
const pickStmtCache = new Map();
const countStmtCache = new Map();

/**
 * Normalizes any genre query into a canonical Constructor structure:
 * {
 *   conjunction: 'AND' | 'OR',
 *   groups: [
 *     { operator: 'AND' | 'OR', genres: string[] },
 *     ...
 *   ]
 * }
 */
export function normalizeGenreQuery(input) {
  if (!input) {
    return { conjunction: 'AND', groups: [] };
  }

  // Already a constructor object
  if (typeof input === 'object' && Array.isArray(input.groups)) {
    const conjunction = String(input.conjunction).toUpperCase() === 'OR' ? 'OR' : 'AND';
    const groups = [];

    for (const grp of input.groups) {
      if (!grp) continue;
      const operator = String(grp.operator).toUpperCase() === 'AND' ? 'AND' : 'OR';
      const rawList = Array.isArray(grp.genres)
        ? grp.genres
        : typeof grp.genres === 'string'
          ? grp.genres.split(/[,/|;]/)
          : [];

      const cleanGenres = Array.from(
        new Set(
          rawList
            .map((g) => (typeof g === 'string' ? g.trim() : ''))
            .filter((g) => g.length > 0 && g.toLowerCase() !== 'all')
        )
      ).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

      if (cleanGenres.length > 0) {
        groups.push({ operator, genres: cleanGenres });
      }
    }

    return { conjunction, groups };
  }

  // Legacy flat array / string
  let rawList = [];
  if (Array.isArray(input.genres)) {
    rawList = input.genres;
  } else if (typeof input.genres === 'string' && input.genres.trim()) {
    rawList = input.genres.split(/[,/|;]/);
  } else if (typeof input === 'string' && input.trim()) {
    rawList = input.split(/[,/|;]/);
  } else if (input.genre && typeof input.genre === 'string') {
    rawList = [input.genre];
  }

  const cleanGenres = Array.from(
    new Set(
      rawList
        .map((g) => (typeof g === 'string' ? g.trim() : ''))
        .filter((g) => g.length > 0 && g.toLowerCase() !== 'all')
    )
  ).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

  if (cleanGenres.length === 0) {
    return { conjunction: 'AND', groups: [] };
  }

  const operator = String(input.genreMode).toUpperCase() === 'AND' ? 'AND' : 'OR';
  return {
    conjunction: 'AND',
    groups: [{ operator, genres: cleanGenres }]
  };
}

function buildGenreSQLClause(query) {
  if (!query || !query.groups || query.groups.length === 0) {
    return '';
  }

  const groupClauses = [];
  for (let i = 0; i < query.groups.length; i++) {
    const grp = query.groups[i];
    const conditions = [];

    for (let j = 0; j < grp.genres.length; j++) {
      conditions.push(
        `instr(',' || replace(lower(genre), ', ', ',') || ',', ',' || lower(@g_${i}_${j}) || ',') > 0`
      );
    }

    if (conditions.length > 0) {
      groupClauses.push(`(${conditions.join(` ${grp.operator} `)})`);
    }
  }

  if (groupClauses.length === 0) return '';
  return `AND (${groupClauses.join(` ${query.conjunction} `)})`;
}

function getGenreCacheKey(query) {
  if (!query || !query.groups || query.groups.length === 0) return 'none';
  const parts = query.groups.map((g) => `${g.operator}:${g.genres.length}`);
  return `${query.conjunction}_${parts.join('_')}`;
}

function getPickActiveStmt(query) {
  const key = getGenreCacheKey(query);
  let stmt = pickStmtCache.get(key);
  if (stmt) return stmt;

  const genreClause = buildGenreSQLClause(query);
  const sql = `
    SELECT * FROM torrents
    WHERE status = 'active'
      AND id != @excludeId1
      AND id != @excludeId2
      ${genreClause}
      AND (@yearFrom IS NULL OR (year_end IS NOT NULL AND year_end >= @yearFrom))
      AND (@yearTo IS NULL OR (year_start IS NOT NULL AND year_start <= @yearTo))
    ORDER BY last_played ASC, RANDOM()
    LIMIT 1
  `;

  stmt = db.prepare(sql);
  pickStmtCache.set(key, stmt);
  return stmt;
}

function getCountMatchingStmt(query) {
  const key = getGenreCacheKey(query);
  let stmt = countStmtCache.get(key);
  if (stmt) return stmt;

  const genreClause = buildGenreSQLClause(query);
  const sql = `
    SELECT COUNT(*) AS count FROM torrents
    WHERE status = 'active'
      ${genreClause}
      AND (@yearFrom IS NULL OR (year_end IS NOT NULL AND year_end >= @yearFrom))
      AND (@yearTo IS NULL OR (year_start IS NOT NULL AND year_start <= @yearTo))
  `;

  stmt = db.prepare(sql);
  countStmtCache.set(key, stmt);
  return stmt;
}

function normalizeFilterParams(params = {}) {
  let excludeId1 = 0;
  let excludeId2 = 0;
  let yearFrom = null;
  let yearTo = null;

  if (typeof params === 'number') {
    excludeId1 = params;
    return {
      excludeId1,
      excludeId2: 0,
      genreQuery: { conjunction: 'AND', groups: [] },
      yearFrom: null,
      yearTo: null
    };
  }

  if (typeof params === 'object' && params !== null) {
    excludeId1 = params.excludeId1 ?? 0;
    excludeId2 = params.excludeId2 ?? 0;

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

  const genreQuery = normalizeGenreQuery(params.genreConstructor || params);

  // Normalize range ordering
  if (yearFrom !== null && yearTo !== null && yearFrom > yearTo) {
    const tmp = yearFrom;
    yearFrom = yearTo;
    yearTo = tmp;
  }

  return { excludeId1, excludeId2, genreQuery, yearFrom, yearTo };
}

export const statements = {
  insertTorrent: db.prepare(`
    INSERT INTO torrents (title, magnet, genre, year, year_start, year_end)
    VALUES (@title, @magnet, @genre, @year, @year_start, @year_end)
    ON CONFLICT(magnet) DO UPDATE SET
      title = COALESCE(excluded.title, torrents.title),
      genre = COALESCE(excluded.genre, torrents.genre),
      year = COALESCE(excluded.year, torrents.year),
      year_start = COALESCE(excluded.year_start, torrents.year_start),
      year_end = COALESCE(excluded.year_end, torrents.year_end)
  `),
  pickRandomActive: {
    get: (params = {}) => {
      const normalized = normalizeFilterParams(params);
      const stmt = getPickActiveStmt(normalized.genreQuery);

      const queryParams = {
        excludeId1: normalized.excludeId1,
        excludeId2: normalized.excludeId2,
        yearFrom: normalized.yearFrom,
        yearTo: normalized.yearTo
      };

      for (let i = 0; i < normalized.genreQuery.groups.length; i++) {
        const grp = normalized.genreQuery.groups[i];
        for (let j = 0; j < grp.genres.length; j++) {
          queryParams[`g_${i}_${j}`] = grp.genres[j];
        }
      }

      return stmt.get(queryParams);
    }
  },
  getTorrentById: db.prepare(`
    SELECT * FROM torrents WHERE id = ?
  `),
  updateFileList: db.prepare(`
    UPDATE torrents SET file_list = ? WHERE id = ?
  `),
  getFileList: db.prepare(`
    SELECT id, title, genre, year, year_start, year_end, file_list, magnet FROM torrents WHERE id = ?
  `),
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
      year_start = COALESCE(@year_start, year_start),
      year_end = COALESCE(@year_end, year_end),
      title = COALESCE(@title, title)
    WHERE id = @id
  `),
  countActive: db.prepare(`
    SELECT COUNT(*) AS count FROM torrents WHERE status = 'active'
  `),
  countMatching: {
    get: (params = {}) => {
      const normalized = normalizeFilterParams(params);
      const stmt = getCountMatchingStmt(normalized.genreQuery);

      const queryParams = {
        yearFrom: normalized.yearFrom,
        yearTo: normalized.yearTo
      };

      for (let i = 0; i < normalized.genreQuery.groups.length; i++) {
        const grp = normalized.genreQuery.groups[i];
        for (let j = 0; j < grp.genres.length; j++) {
          queryParams[`g_${i}_${j}`] = grp.genres[j];
        }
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
  },

  // Play History
  addPlayHistory: db.prepare(`
    INSERT INTO play_history (torrent_id, title, filename, genre, year_start, year_end, played_at)
    VALUES (@torrent_id, @title, @filename, @genre, @year_start, @year_end, @played_at)
  `),
  getPlayHistory(limit = 60) {
    return db
      .prepare(
        `SELECT h.*, t.is_favorite AS is_release_favorite,
                EXISTS(SELECT 1 FROM favorites f WHERE f.type = 'track' AND f.filename = h.filename AND f.title = h.title) AS is_track_favorite
         FROM play_history h
         LEFT JOIN torrents t ON t.id = h.torrent_id
         ORDER BY h.played_at DESC
         LIMIT ?`
      )
      .all(limit);
  },
  getHistoryItem(id) {
    return db.prepare(`SELECT * FROM play_history WHERE id = ?`).get(id);
  },
  getPreviousHistory(currentHistoryId) {
    if (!currentHistoryId) {
      return db.prepare(`SELECT * FROM play_history ORDER BY played_at DESC LIMIT 1 OFFSET 1`).get();
    }
    return db.prepare(`SELECT * FROM play_history WHERE id < ? ORDER BY id DESC LIMIT 1`).get(currentHistoryId);
  },

  // Releases Management & Infinite Scroll
  getReleases({
    page = 1,
    limit = 30,
    search = '',
    status = 'all',
    sortBy = 'title',
    order = 'asc'
  } = {}) {
    const cleanPage = Math.max(1, parseInt(page, 10) || 1);
    const cleanLimit = Math.min(100, Math.max(10, parseInt(limit, 10) || 30));
    const offset = (cleanPage - 1) * cleanLimit;

    const whereClauses = ['1=1'];
    const params = { limit: cleanLimit, offset };

    if (status === 'favorites') {
      whereClauses.push('is_favorite = 1');
    } else if (status && status !== 'all') {
      whereClauses.push('status = @status');
      params.status = status;
    }

    if (search && search.trim()) {
      whereClauses.push('(lower(title) LIKE @search OR lower(genre) LIKE @search)');
      params.search = `%${search.trim().toLowerCase()}%`;
    }

    const whereSQL = whereClauses.join(' AND ');

    // Safe sort column mapping
    const sortColMap = {
      title: 'title',
      year: 'COALESCE(year_start, year, 0)',
      last_played: 'last_played',
      status: 'status',
      id: 'id'
    };
    const sortCol = sortColMap[sortBy] || 'title';
    const sortDir = String(order).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';

    const countRow = db.prepare(`SELECT COUNT(*) AS total FROM torrents WHERE ${whereSQL}`).get(params);
    const total = countRow ? countRow.total : 0;

    const query = `
      SELECT id, title, magnet, genre, year, year_start, year_end, status, last_played, is_favorite
      FROM torrents
      WHERE ${whereSQL}
      ORDER BY ${sortCol} ${sortDir}
      LIMIT @limit OFFSET @offset
    `;
    const releases = db.prepare(query).all(params);

    return {
      releases,
      total,
      page: cleanPage,
      limit: cleanLimit,
      totalPages: Math.ceil(total / cleanLimit)
    };
  },
  getReleaseCounts() {
    const row = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'banned' THEN 1 ELSE 0 END) AS banned,
        SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead,
        SUM(CASE WHEN is_favorite = 1 THEN 1 ELSE 0 END) AS favorites
      FROM torrents
    `).get();
    return row || { total: 0, active: 0, banned: 0, dead: 0, favorites: 0 };
  },
  toggleFavoriteRelease(id) {
    const row = db.prepare(`SELECT is_favorite FROM torrents WHERE id = ?`).get(id);
    if (!row) return 0;
    const nextVal = row.is_favorite ? 0 : 1;
    db.prepare(`UPDATE torrents SET is_favorite = ? WHERE id = ?`).run(nextVal, id);
    return nextVal;
  },
  toggleFavoriteTrack({ title, filename, genre = null, year_start = null, year_end = null, torrent_id = null }) {
    const existing = db
      .prepare(`SELECT id FROM favorites WHERE type = 'track' AND title = ? AND filename = ?`)
      .get(title, filename);

    if (existing) {
      db.prepare(`DELETE FROM favorites WHERE id = ?`).run(existing.id);
      return 0; // un-favorited
    } else {
      db.prepare(
        `INSERT INTO favorites (type, torrent_id, title, filename, genre, year_start, year_end, created_at)
         VALUES ('track', ?, ?, ?, ?, ?, ?, ?)`
      ).run(torrent_id, title, filename, genre, year_start, year_end, Date.now());
      return 1; // favorited
    }
  },
  isTrackFavorite(title, filename) {
    const row = db
      .prepare(`SELECT 1 FROM favorites WHERE type = 'track' AND title = ? AND filename = ?`)
      .get(title, filename);
    return Boolean(row);
  }
};

export default db;