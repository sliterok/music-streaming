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
  res.json(engine.getStatus());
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
    const { genres, genre, genreMode, yearFrom, yearTo, year } = req.body || {};
    const result = statements.countMatching.get({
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
    const { genres, genre, genreMode, yearFrom, yearTo, year } = req.body || {};
    const status = await engine.setFilter({ genres, genre, genreMode, yearFrom, yearTo, year });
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

app.post('/api/ban', async (req, res) => {
  try {
    const status = await engine.skip(true);
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;

engine.init().then(() => {
  app.listen(PORT, () => {
    console.log(`Torrent Radio running at http://localhost:${PORT}`);
  });
});