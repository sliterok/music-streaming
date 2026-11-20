import express from 'express';
import mime from 'mime-types';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RadioEngine } from './engine.js';
import db, { statements, normalizeGenreQuery } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env if present
if (fs.existsSync('.env')) {
  try {
    const envContent = fs.readFileSync('.env', 'utf8');
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const [key, ...rest] = trimmed.split('=');
      if (key && rest.length > 0) {
        process.env[key.trim()] = rest.join('=').trim().replace(/^["']|["']$/g, '');
      }
    }
  } catch (err) {
    console.warn('Could not read .env file:', err.message);
  }
}

let GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
let GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';
let APP_URL = process.env.APP_URL || '';

const app = express();
const engine = new RadioEngine();

app.set('trust proxy', true);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function getAppBaseUrl(req) {
  const envUrl = process.env.APP_URL || APP_URL;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

// Middleware: extract authenticated user (OAuth-ready, defaults to user 1)
// Cookie helper
function getCookie(req, name) {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  const match = cookieHeader.match(new RegExp('(^|;\\s*)(' + name + ')=([^;]*)'));
  return match ? decodeURIComponent(match[3]) : null;
}

// Global CORS & Auth Middleware
app.use((req, res, next) => {
  const headerUser = req.headers['x-user-id'];
  const cookieUser = getCookie(req, 'radio_user_id');
  const queryUser = req.query.user_id;
  const rawId = headerUser || cookieUser || queryUser;
  req.userId = rawId ? parseInt(rawId, 10) || 1 : 1;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, x-user-id');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  if (req.method === 'OPTIONS') return res.sendStatus(200);

  next();
});

// GITHUB OAUTH ROUTES
// 1. Initiate OAuth
app.get('/auth/github', (req, res) => {
  if (!GITHUB_CLIENT_ID) {
    return res.redirect('/?auth_modal=setup');
  }
  const state = Math.random().toString(36).substring(2);
  const redirectUri = `${getAppBaseUrl(req)}/auth`;
  const authUrl = `https://github.com/login/oauth/authorize?client_id=${GITHUB_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=user:email&state=${state}`;
  res.redirect(authUrl);
});

// 2. GitHub Callback at /auth (Exact requested redirect url)
app.get('/auth', async (req, res) => {
  const { code, error, error_description } = req.query;

  if (error) {
    return res.redirect(`/?auth_error=${encodeURIComponent(error_description || error)}`);
  }

  if (!code) {
    return res.redirect('/?auth_error=missing_code');
  }

  try {
    const redirectUri = `${getAppBaseUrl(req)}/auth`;
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri
      })
    });

    const tokenData = await tokenRes.json();
    if (tokenData.error) {
      return res.redirect(`/?auth_error=${encodeURIComponent(tokenData.error_description || tokenData.error)}`);
    }

    const accessToken = tokenData.access_token;

    // Fetch user profile from GitHub
    const ghUserRes = await fetch('https://api.github.com/user', {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'User-Agent': 'TorrentRadio-App'
      }
    });
    const ghUser = await ghUserRes.json();

    let email = ghUser.email;
    if (!email) {
      try {
        const emailRes = await fetch('https://api.github.com/user/emails', {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'User-Agent': 'TorrentRadio-App'
          }
        });
        const emails = await emailRes.json();
        if (Array.isArray(emails)) {
          const primary = emails.find((e) => e.primary && e.verified) || emails[0];
          if (primary) email = primary.email;
        }
      } catch {}
    }
    if (!email) email = `${ghUser.login}@users.noreply.github.com`;

    const user = statements.findOrCreateGitHubUser({
      githubId: String(ghUser.id),
      email,
      displayName: ghUser.name || ghUser.login,
      avatarUrl: ghUser.avatar_url
    });

    res.setHeader('Set-Cookie', `radio_user_id=${user.id}; Path=/; Max-Age=2592000; SameSite=Lax`);
    res.redirect(`/?login_success=1&user_id=${user.id}`);
  } catch (err) {
    console.error('[GitHub OAuth Error]', err);
    res.redirect(`/?auth_error=${encodeURIComponent(err.message)}`);
  }
});

// OAuth Config API
app.get('/api/auth/config', (req, res) => {
  res.json({
    isConfigured: Boolean(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET),
    clientId: GITHUB_CLIENT_ID ? GITHUB_CLIENT_ID.slice(0, 8) + '...' : null,
    redirectUri: `${getAppBaseUrl(req)}/auth`
  });
});

app.post('/api/auth/config', (req, res) => {
  const { clientId, clientSecret } = req.body || {};
  if (clientId) GITHUB_CLIENT_ID = clientId.trim();
  if (clientSecret) GITHUB_CLIENT_SECRET = clientSecret.trim();

  try {
    fs.writeFileSync('.env', `GITHUB_CLIENT_ID=${GITHUB_CLIENT_ID}\nGITHUB_CLIENT_SECRET=${GITHUB_CLIENT_SECRET}\n`, 'utf8');
  } catch {}

  res.json({ success: true, isConfigured: Boolean(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET) });
});

// Dev / Demo login for instant testing without setting GitHub app keys
app.post('/api/auth/dev-login', (req, res) => {
  const { username = 'octocat' } = req.body || {};
  const user = statements.findOrCreateGitHubUser({
    githubId: '583231',
    email: `${username}@github.dev`,
    displayName: username,
    avatarUrl: 'https://avatars.githubusercontent.com/u/583231?v=4'
  });
  res.setHeader('Set-Cookie', `radio_user_id=${user.id}; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json({ success: true, user });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'radio_user_id=1; Path=/; Max-Age=0; SameSite=Lax');
  res.json({ success: true });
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
  res.json(engine.getStatus(req.userId));
});

// Engine Playback Controls
app.post('/api/skip', async (req, res) => {
  try {
    await engine.skip(false);
    res.json(engine.getStatus(req.userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/prev', async (req, res) => {
  try {
    await engine.prev();
    res.json(engine.getStatus(req.userId));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ban', async (req, res) => {
  try {
    await engine.skip(true);
    res.json(engine.getStatus(req.userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/pin', (req, res) => {
  try {
    const { torrentId } = req.body || {};
    engine.togglePinRelease(torrentId ? parseInt(torrentId, 10) : null);
    res.json(engine.getStatus(req.userId));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/play', async (req, res) => {
  try {
    const { torrentId, filename, pin } = req.body || {};
    if (!torrentId) return res.status(400).json({ error: 'Missing torrentId' });
    await engine.playSpecificTrack({
      torrentId: parseInt(torrentId, 10),
      filename,
      pin: Boolean(pin)
    });
    res.json(engine.getStatus(req.userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Current Release Tracks Inspection
// Current Release Tracks Inspection (Includes Magnet)
app.get('/api/current/files', (req, res) => {
  try {
    const slot = engine.currentSlot;
    if (!slot?.dbId) return res.json({ id: null, title: null, files: [] });
    if (!slot?.dbId) return res.json({ id: null, title: null, magnet: null, files: [] });
    const files = engine.getCurrentReleaseFiles();
    const row = statements.getTorrentById.get(slot.dbId);
    res.json({
      id: slot.dbId,
      title: slot.title,
      magnet: row?.magnet || null,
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
    await engine.setFilter({
      genreConstructor,
      genres,
      genre,
      genreMode,
      yearFrom,
      yearTo,
      year
    });
    res.json(engine.getStatus(req.userId));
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
    }, req.userId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/releases/counts', (req, res) => {
  try {
    const counts = statements.getReleaseCounts(req.userId);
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
