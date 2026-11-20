import express from 'express';
import mime from 'mime-types';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RadioEngine } from './engine.js';
import db, { statements, normalizeGenreQuery } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const engine = new RadioEngine();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Middleware: extract authenticated user (OAuth-ready, defaults to user 1)
app.use((req, res, next) => {
  const userIdHeader = req.headers['x-user-id'];
  req.userId = userIdHeader ? parseInt(userIdHeader, 10) || 1 : 1;
  next();
});

// Stream audio with HTTP Range support
app.get('/api/stream', (req, res) => {
  const slot = engine.getSlotForStream(req.query.slotId);
  if (!slot || !slot.file || slot.torrent?.destroyed || slot.file.destroyed) {
    return res.status(503).json({ error: 'Stream not ready' });
  }

  const file = slot.file;
  const totalSize = file.length;
  const contentType = mime.lookup(file.name) || 'audio/mpeg';
  const range = req.headers.range;

  try {
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? Math.min(parseInt(parts[1], 10), totalSize - 1) : totalSize - 1;

      if (isNaN(start) || start >= totalSize || end < start) {
        res.status(416).set('Content-Range', `bytes */${totalSize}`);
        return res.end();
      }

      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType,
        'Cache-Control': 'no-store'
      });

      const stream = file.createReadStream({ start, end });
      stream.on('error', (err) => {
        console.warn('[Stream Error]', err.message);
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      res.on('close', () => {
        try { stream.destroy(); } catch {}
      });
      stream.pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': totalSize,
        'Accept-Ranges': 'bytes',
        'Content-Type': contentType,
        'Cache-Control': 'no-store'
      });

      const stream = file.createReadStream();
      stream.on('error', (err) => {
        console.warn('[Stream Error]', err.message);
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      res.on('close', () => {
        try { stream.destroy(); } catch {}
      });
      stream.pipe(res);
    }
  } catch (err) {
    console.warn('[Stream Handler Error]', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    } else {
      res.end();
    }
  }
});

// Engine Status
app.get('/api/status', (req, res) => {
  res.json(engine.getStatus());
});

// Engine Playback Controls
app.post('/api/skip', async (req, res) => {
  try {
    const status = await engine.skip(false);
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/prev', async (req, res) => {
  try {
    const status = await engine.prev();
    res.json(status);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ban', async (req, res) => {
  try {
    const status = await engine.skip(true);
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/pin', (req, res) => {
  try {
    const { torrentId } = req.body || {};
    const status = engine.togglePinRelease(torrentId ? parseInt(torrentId, 10) : null);
    res.json(status);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/play', async (req, res) => {
  try {
    const { torrentId, filename, pin } = req.body || {};
    if (!torrentId) return res.status(400).json({ error: 'Missing torrentId' });
    const status = await engine.playSpecificTrack({
      torrentId: parseInt(torrentId, 10),
      filename,
      pin: Boolean(pin)
    });
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Current Release Tracks Inspection
app.get('/api/current/files', (req, res) => {
  try {
    const slot = engine.currentSlot;
    if (!slot?.dbId) return res.json({ id: null, title: null, files: [] });
    const files = engine.getCurrentReleaseFiles();
    res.json({
      id: slot.dbId,
      title: slot.title,
      files
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Inspect Any Release Files
app.get('/api/releases/:id/files', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = statements.getTorrentById.get(id);
    if (!row) return res.status(404).json({ error: 'Release not found' });
    const files = await engine.inspectTorrentFiles(id);
    res.json({
      id,
      title: row.title,
      magnet: row.magnet,
      files
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Filters & Constructor
app.get('/api/filters', (req, res) => {
  res.json({
    genres: statements.getDistinctGenres(),
    years: statements.getDistinctYears(),
    currentFilter: engine.currentFilter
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

app.post('/api/filter', async (req, res) => {
  try {
    const { genreConstructor, genres, genre, genreMode, yearFrom, yearTo, year } = req.body || {};
    const status = await engine.setFilter({
      genreConstructor,
      genres,
      genre,
      genreMode,
      yearFrom,
      yearTo,
      year
    });
    res.json(status);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// User & OAuth Endpoints
app.get('/api/auth/me', (req, res) => {
  try {
    const user = statements.getUser(req.userId);
    res.json({ user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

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
    const { pinned_release_id, filter_json } = req.body || {};
    const updated = statements.updateUserSettings(req.userId, {
      pinned_release_id,
      filter_json
    });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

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
    const targetTitle = title || engine.currentSlot?.title;
    const targetFilename = filename || engine.currentSlot?.filename;
    const targetGenre = genre || engine.currentSlot?.genre;
    const targetYearStart = year_start || engine.currentSlot?.year_start;
    const targetYearEnd = year_end || engine.currentSlot?.year_end;
    const targetTorrentId = torrent_id || engine.currentSlot?.dbId;

    if (!targetTitle || !targetFilename) {
      return res.status(400).json({ error: 'Missing title or filename' });
    }

    const isFavorite = statements.toggleFavoriteTrack(
      {
        title: targetTitle,
        filename: targetFilename,
        genre: targetGenre,
        year_start: targetYearStart,
        year_end: targetYearEnd,
        torrent_id: targetTorrentId
      },
      req.userId
    );

    res.json({ success: true, isFavorite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/favorites/release', (req, res) => {
  try {
    const id = parseInt(req.body.id || req.body.torrent_id || engine.currentSlot?.dbId, 10);
    if (!id) return res.status(400).json({ error: 'Missing release id' });
    const isFavorite = statements.toggleFavoriteRelease(id, req.userId);
    res.json({ success: true, isFavorite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/user/history', (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 60;
    const history = statements.getUserHistory(req.userId, limit);
    res.json({ history });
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
  console.log(`Radio Server running at http://localhost:${PORT}`);
});

engine.init().catch((err) => {
  console.error('[Engine Init Error]', err.message);
});
