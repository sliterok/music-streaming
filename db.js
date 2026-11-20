import Database from 'better-sqlite3';

const db = new Database('radio.db');
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS torrents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    magnet TEXT UNIQUE NOT NULL,
    status TEXT DEFAULT 'active', -- 'active', 'dead', 'banned'
    last_played INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_status_played ON torrents(status, last_played);
`);

const pickActiveStmt = db.prepare(`
  SELECT * FROM torrents
  WHERE status = 'active' AND id != ? AND id != ?
  ORDER BY last_played ASC, RANDOM()
  LIMIT 1
`);

export const statements = {
  insertTorrent: db.prepare(`
    INSERT OR IGNORE INTO torrents (title, magnet)
    VALUES (@title, @magnet)
  `),
  pickRandomActive: {
    get: (excludeId1 = 0, excludeId2 = 0) => pickActiveStmt.get(excludeId1, excludeId2)
  },
  markPlayed: db.prepare(`
    UPDATE torrents SET last_played = ? WHERE id = ?
  `),
  updateStatus: db.prepare(`
    UPDATE torrents SET status = ? WHERE id = ?
  `),
  countActive: db.prepare(`
    SELECT COUNT(*) AS count FROM torrents WHERE status = 'active'
  `)
};

export default db;