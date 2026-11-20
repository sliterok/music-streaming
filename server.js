import express from 'express';
import mime from 'mime-types';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RadioEngine } from './engine.js';
import { statements } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const engine = new RadioEngine();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/stream', (req, res) => {
  const slot = engine.currentSlot;
  if (!slot || !slot.file || slot.torrent?.destroyed || slot.file._destroyed) {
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
        console.error('[Stream Error]', err.message);
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      res.on('close', () => stream.destroy());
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
        console.error('[Stream Error]', err.message);
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    }
  } catch (err) {
    console.error('[Stream Handler Error]', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    } else {
      res.end();
    }
  }
});

app.get('/api/status', (req, res) => {
  const status = engine.getStatus();
  const dbRow = status.dbId ? statements.getTorrentById.get(status.dbId) : null;
  res.json({
    ...status,
    magnet: dbRow?.magnet || null
  });
});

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

app.get('/api/next-magnet', (req, res) => {
  try {
    const row = statements.pickRandomActive.get({
      genreConstructor: engine.currentFilter.genreConstructor,
      yearFrom: engine.currentFilter.yearFrom,
      yearTo: engine.currentFilter.yearTo
    });
    if (!row) return res.status(404).json({ error: 'No matching releases found' });
    let files = [];
    if (row.file_list) {
      try { files = JSON.parse(row.file_list); } catch {}
    }
    res.json({
      id: row.id,
      title: row.title,
      magnet: row.magnet,
      genre: row.genre,
      year_start: row.year_start,
      year_end: row.year_end,
      files
    });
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

// Pin release
app.post('/api/pin', (req, res) => {
  try {
    const { torrentId } = req.body || {};
    const status = engine.togglePinRelease(torrentId ? parseInt(torrentId, 10) : null);
    res.json(status);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Play History
app.get('/api/history', (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 50;
    const history = statements.getPlayHistory(limit);
    res.json({ history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/play', async (req, res) => {
  try {
    const { historyId, torrentId, filename, pin } = req.body || {};
    let targetTorrentId = torrentId;
    let targetFilename = filename;

    if (historyId) {
      const item = statements.getHistoryItem(historyId);
      if (!item) return res.status(404).json({ error: 'History item not found' });
      targetTorrentId = item.torrent_id;
      targetFilename = item.filename;
    }

    if (!targetTorrentId) {
      return res.status(400).json({ error: 'Missing torrentId or historyId' });
    }

    const status = await engine.playSpecificTrack({
      torrentId: targetTorrentId,
      filename: targetFilename,
      pin: Boolean(pin)
    });
    res.json(status);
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

app.post('/api/releases/:id/favorite', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const isFavorite = statements.toggleFavoriteRelease(id);
    res.json({ success: true, id, isFavorite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Track Favorites
app.post('/api/tracks/favorite', (req, res) => {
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

    const isFavorite = statements.toggleFavoriteTrack({
      title: targetTitle,
      filename: targetFilename,
      genre: targetGenre,
      year_start: targetYearStart,
      year_end: targetYearEnd,
      torrent_id: targetTorrentId
    });

    res.json({ success: true, isFavorite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Torrent Radio running at http://localhost:${PORT}`);
});

engine.init().catch((err) => {
  console.error('[Engine Init Error]', err.message);
});
