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

export const statements = {
  insertTorrent: db.prepare(`
    INSERT OR IGNORE INTO torrents (title, magnet)
    VALUES (@title, @magnet)
  `),
  pickRandomActive: db.prepare(`
    SELECT * FROM torrents
    WHERE status = 'active'
    ORDER BY RANDOM()
    LIMIT 1
  `),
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