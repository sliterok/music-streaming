import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db, { statements, normalizeGenreQuery } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Middleware: extract authenticated user (OAuth-ready, defaults to user 1)
app.use((req, res, next) => {
  const userIdHeader = req.headers['x-user-id'];
  req.userId = userIdHeader ? parseInt(userIdHeader, 10) || 1 : 1;
  next();
});

// Auth / Profile (OAuth-ready)
app.get('/api/auth/me', (req, res) => {
  try {
    const user = statements.getUser(req.userId);
    res.json({ user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// User Settings (syncs across devices)
app.get('/api/user/settings', (req, res) => {
  try {
    const settings = statements.getUserSettings(req.userId);
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/settings', (req, res) => {
  try {
    const { pinned_release_id, filter_json, player_source } = req.body || {};
    const updated = statements.updateUserSettings(req.userId, {
      pinned_release_id,
      filter_json,
      player_source
    });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// User Favorites (syncs across devices)
app.get('/api/user/favorites', (req, res) => {
  try {
    const favorites = statements.getUserFavorites(req.userId);
    res.json({ favorites });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/favorites/track', (req, res) => {
  try {
    const { title, filename, genre, year_start, year_end, torrent_id } = req.body || {};
    if (!title || !filename) return res.status(400).json({ error: 'Missing title or filename' });
    const isFavorite = statements.toggleFavoriteTrack(
      { title, filename, genre, year_start, year_end, torrent_id },
      req.userId
    );
    res.json({ success: true, isFavorite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/favorites/release', (req, res) => {
  try {
    const id = parseInt(req.body.id || req.body.torrent_id, 10);
    if (!id) return res.status(400).json({ error: 'Missing release id' });
    const isFavorite = statements.toggleFavoriteRelease(id, req.userId);
    res.json({ success: true, isFavorite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// User Play History
app.get('/api/user/history', (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 60;
    const history = statements.getUserHistory(req.userId, limit);
    res.json({ history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/history', (req, res) => {
  try {
    const { torrent_id, title, filename, genre, year_start, year_end } = req.body || {};
    if (!torrent_id || !title || !filename) {
      return res.status(400).json({ error: 'Missing track details' });
    }
    statements.addUserHistory(req.userId, {
      torrent_id,
      title,
      filename,
      genre,
      year_start,
      year_end
    });
    statements.markPlayed.run(Date.now(), torrent_id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Catalog Filters
app.get('/api/filters', (req, res) => {
  res.json({
    genres: statements.getDistinctGenres(),
    years: statements.getDistinctYears()
  });
});

app.post('/api/filter/count', (req, res) => {
  try {
    const { genreConstructor, genres, genre, genreMode, yearFrom, yearTo, year } = req.body || {};
    const result = statements.countMatching.get({
      genreConstructor,
      genres,
      genre,
      genreMode,
      yearFrom,
      yearTo,
      year
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// On-demand Track Dispatching (Client requests next magnet matching filter)
app.post('/api/track/next', (req, res) => {
  try {
    const {
      excludeId1,
      excludeId2,
      pinnedTorrentId,
      genreConstructor,
      genres,
      genreMode,
      yearFrom,
      yearTo
    } = req.body || {};

    let row = null;
    if (pinnedTorrentId) {
      row = statements.getTorrentById.get(pinnedTorrentId);
    }

    if (!row) {
      row = statements.pickRandomActive.get({
        excludeId1,
        excludeId2,
        genreConstructor,
        genres,
        genreMode,
        yearFrom,
        yearTo
      });
    }

    if (!row) {
      return res.status(404).json({ error: 'No active releases found matching filter' });
    }

    let files = [];
    if (row.file_list) {
      try {
        files = JSON.parse(row.file_list);
      } catch {}
    }

    const isReleaseFav = Boolean(statements.getUserFavorites(req.userId).find(f => f.type === 'release' && f.torrent_id === row.id));

    res.json({
      id: row.id,
      title: row.title,
      magnet: row.magnet,
      genre: row.genre,
      year: row.year,
      year_start: row.year_start,
      year_end: row.year_end,
      files,
      isReleaseFavorite: isReleaseFav
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Releases Manager
app.get('/api/releases', (req, res) => {
  try {
    const { page, limit, search, status, sortBy, order } = req.query;
    const result = statements.getReleases({
      page,
      limit,
      search,
      status,
      sortBy,
      order
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/releases/counts', (req, res) => {
  try {
    const counts = statements.getReleaseCounts();
    res.json(counts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/releases/:id', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = statements.getTorrentById.get(id);
    if (!row) return res.status(404).json({ error: 'Release not found' });
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/releases/:id/magnet', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = statements.getTorrentById.get(id);
    if (!row) return res.status(404).json({ error: 'Release not found' });
    res.json({
      id: row.id,
      title: row.title,
      magnet: row.magnet,
      genre: row.genre,
      year_start: row.year_start,
      year_end: row.year_end
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/releases/:id/files', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = statements.getTorrentById.get(id);
    if (!row) return res.status(404).json({ error: 'Release not found' });

    let files = [];
    if (row.file_list) {
      try {
        files = JSON.parse(row.file_list);
      } catch {}
    }
    res.json({
      id: row.id,
      title: row.title,
      magnet: row.magnet,
      files
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/releases/:id/files', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { files } = req.body || {};
    if (Array.isArray(files)) {
      statements.updateFileList.run(JSON.stringify(files), id);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/releases/:id/status', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { status } = req.body;
    if (!['active', 'banned', 'dead'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    statements.updateStatus.run(status, id);
    res.json({ success: true, id, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Persistence & Catalog Server running at http://localhost:${PORT}`);
  console.log('BitTorrent streaming decommissioned from server. Server IP is safe.');
});
