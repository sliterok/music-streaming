import Database from 'better-sqlite3';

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

const pickActiveStmt = db.prepare(`
  SELECT * FROM torrents
  WHERE status = 'active'
    AND id != @excludeId1
    AND id != @excludeId2
    AND (@genre IS NULL OR @genre = '' OR lower(genre) LIKE '%' || lower(@genre) || '%')
    AND (@year IS NULL OR @year = 0 OR year = @year)
  ORDER BY last_played ASC, RANDOM()
  LIMIT 1
`);

const rawGenresStmt = db.prepare(`
  SELECT DISTINCT genre FROM torrents
  WHERE status = 'active' AND genre IS NOT NULL AND TRIM(genre) != ''
`);

const distinctYearsStmt = db.prepare(`
  SELECT DISTINCT year FROM torrents
  WHERE status = 'active' AND year IS NOT NULL AND year > 0
  ORDER BY year DESC
`);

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
      if (typeof params === 'object' && params !== null) {
        return pickActiveStmt.get({
          excludeId1: params.excludeId1 ?? 0,
          excludeId2: params.excludeId2 ?? 0,
          genre: params.genre ?? null,
          year: params.year ?? null
        });
      }
      return pickActiveStmt.get({
        excludeId1: params ?? 0,
        excludeId2: 0,
        genre: null,
        year: null
      });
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
  countMatching: db.prepare(`
    SELECT COUNT(*) AS count FROM torrents
    WHERE status = 'active'
      AND (@genre IS NULL OR @genre = '' OR lower(genre) LIKE '%' || lower(@genre) || '%')
      AND (@year IS NULL OR @year = 0 OR year = @year)
  `),
  getDistinctGenres() {
    const rows = rawGenresStmt.all();
    const set = new Set();
    for (const r of rows) {
      if (!r.genre) continue;
      const parts = r.genre.split(/[,/;|]/).map((s) => s.trim()).filter(Boolean);
      for (const p of parts) set.add(p);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  },
  getDistinctYears() {
    return distinctYearsStmt.all().map((r) => r.year);
  }
};

export default db;
