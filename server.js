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
  let userId = rawId ? parseInt(rawId, 10) : null;

  if (!userId || isNaN(userId)) {
    // Auto-create guest user for brand new visitor
    const guest = statements.createGuestUser();
    userId = guest.id;
    res.setHeader('Set-Cookie', `radio_user_id=${userId}; Path=/; Max-Age=31536000; SameSite=Lax`);
  } else {
    const existing = statements.getUser(userId);
    if (!existing) {
      const guest = statements.createGuestUser();
      userId = guest.id;
      res.setHeader('Set-Cookie', `radio_user_id=${userId}; Path=/; Max-Age=31536000; SameSite=Lax`);
    }
  }

  req.userId = userId;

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

    const prevUserId = parseInt(getCookie(req, 'radio_user_id'), 10);
    if (prevUserId && prevUserId !== user.id) {
      try {
        statements.migrateUserData(prevUserId, user.id);
      } catch (e) {
        console.warn('Migration error:', e.message);
      }
    }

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
  const prevUserId = parseInt(getCookie(req, 'radio_user_id'), 10);
  if (prevUserId && prevUserId !== user.id) {
    try {
      statements.migrateUserData(prevUserId, user.id);
    } catch (e) {}
  }
  res.setHeader('Set-Cookie', `radio_user_id=${user.id}; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json({ success: true, user });
});

app.post('/api/auth/logout', (req, res) => {
  const guest = statements.createGuestUser();
  res.setHeader('Set-Cookie', `radio_user_id=${guest.id}; Path=/; Max-Age=31536000; SameSite=Lax`);
  res.json({ success: true, guestId: guest.id });
});

// MediaSession Artwork Endpoint
app.get('/api/artwork', (req, res) => {
  const size = parseInt(req.query.size, 10) || 512;
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="${size}" height="${size}">
      <defs>
        <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#09090b" />
          <stop offset="50%" stop-color="#18181b" />
          <stop offset="100%" stop-color="#0f172a" />
        </linearGradient>
        <linearGradient id="disc" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#38bdf8" />
          <stop offset="50%" stop-color="#6366f1" />
          <stop offset="100%" stop-color="#ec4899" />
        </linearGradient>
        <radialGradient id="groove" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#000000" stop-opacity="0" />
          <stop offset="70%" stop-color="#000000" stop-opacity="0.3" />
          <stop offset="100%" stop-color="#000000" stop-opacity="0.8" />
        </radialGradient>
      </defs>
      <rect width="512" height="512" rx="64" fill="url(#bg)" />
      <circle cx="256" cy="256" r="180" fill="#121214" stroke="#27272a" stroke-width="4" />
      <circle cx="256" cy="256" r="180" fill="url(#groove)" />
      <circle cx="256" cy="256" r="150" fill="none" stroke="#27272a" stroke-width="1.5" stroke-dasharray="8 4" opacity="0.6" />
      <circle cx="256" cy="256" r="120" fill="none" stroke="#27272a" stroke-width="1.5" stroke-dasharray="12 6" opacity="0.6" />
      <circle cx="256" cy="256" r="90" fill="none" stroke="#27272a" stroke-width="1.5" opacity="0.6" />
      <circle cx="256" cy="256" r="68" fill="url(#disc)" />
      <circle cx="256" cy="256" r="14" fill="#09090b" stroke="#ffffff" stroke-width="3" />
      <rect x="232" y="240" width="4" height="32" rx="2" fill="#ffffff" />
      <rect x="240" y="232" width="4" height="48" rx="2" fill="#ffffff" />
      <rect x="248" y="224" width="4" height="64" rx="2" fill="#ffffff" />
      <rect x="256" y="220" width="4" height="72" rx="2" fill="#ffffff" />
      <rect x="264" y="228" width="4" height="56" rx="2" fill="#ffffff" />
      <rect x="272" y="236" width="4" height="40" rx="2" fill="#ffffff" />
      <rect x="280" y="244" width="4" height="24" rx="2" fill="#ffffff" />
    </svg>
  `;
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(svg.trim());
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

// Serve Album / Track Cover Art
app.get('/api/cover', async (req, res) => {
  try {
    const { torrentId, slotId, f } = req.query;
    const cover = await engine.getCoverArt(torrentId, slotId, f);
    if (!cover || !cover.buffer) {
      return res.status(404).json({ error: 'No cover art found' });
    }
    res.set({
      'Content-Type': cover.mime || 'image/jpeg',
      'Content-Length': cover.buffer.length,
      'Cache-Control': 'public, max-age=3600'
    });
    res.end(cover.buffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Engine Status
app.get('/api/status', async (req, res) => {
  try {
    const status = await engine.getStatus(req.userId);
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Engine Playback Controls
app.post('/api/skip', async (req, res) => {
  try {
    const activeDeviceId = req.body?.deviceId || req.headers['x-device-id'] || null;
    const status = await engine.skip(false, req.userId, activeDeviceId);
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/prev', async (req, res) => {
  try {
    const activeDeviceId = req.body?.deviceId || req.headers['x-device-id'] || null;
    const status = await engine.prev(req.userId, activeDeviceId);
    res.json(status);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ban', async (req, res) => {
  try {
    const activeDeviceId = req.body?.deviceId || req.headers['x-device-id'] || null;
    const status = await engine.skip(true, req.userId, activeDeviceId);
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/pin', async (req, res) => {
  try {
    const { torrentId } = req.body || {};
    const status = await engine.togglePinRelease(torrentId ? parseInt(torrentId, 10) : null, req.userId);
    res.json(status);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Rebranded Album Mode endpoint (alias to pin)
app.post('/api/album-mode', async (req, res) => {
  try {
    const { torrentId } = req.body || {};
    const status = await engine.togglePinRelease(torrentId ? parseInt(torrentId, 10) : null, req.userId);
    res.json(status);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/user/playback', async (req, res) => {
  try {
    const { volume, position, duration, isPlaying, shuffle, shuffleMode, loopMode, deviceId } = req.body || {};
    const activeDeviceId = deviceId || req.headers['x-device-id'] || null;
    const status = await engine.updatePlaybackState(req.userId, {
      volume,
      position,
      duration,
      isPlaying,
      shuffle,
      shuffleMode,
      loopMode,
      deviceId: activeDeviceId
    });
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/play', async (req, res) => {
  try {
    const { torrentId, filename, deviceId } = req.body || {};
    if (!torrentId) return res.status(400).json({ error: 'Missing torrentId' });
    const activeDeviceId = deviceId || req.headers['x-device-id'] || null;
    const status = await engine.playSpecificTrack({
      torrentId: parseInt(torrentId, 10),
      filename,
      deviceId: activeDeviceId
    }, req.userId);
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Current Release Tracks Inspection (Includes Magnet)
app.get('/api/current/files', async (req, res) => {
  try {
    const data = await engine.getCurrentReleaseFiles(req.userId);
    res.json(data);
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
app.get('/api/filters', async (req, res) => {
  const status = await engine.getStatus(req.userId);
  res.json({
    genres: statements.getDistinctGenres(),
    years: statements.getDistinctYears(),
    currentFilter: status.currentFilter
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
    }, req.userId);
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
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 40;
    const result = statements.getUserHistory(req.userId, { page, limit });
    res.json(result);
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
