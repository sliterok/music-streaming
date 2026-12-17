import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { statements, normalizeGenreQuery } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env if present (do not overwrite existing environment variables)
if (fs.existsSync('.env')) {
  try {
    const envContent = fs.readFileSync('.env', 'utf8');
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const [key, ...rest] = trimmed.split('=');
      const k = key?.trim();
      if (k && rest.length > 0 && process.env[k] === undefined) {
        process.env[k] = rest.join('=').trim().replace(/^["']|["']$/g, '');
      }
    }
  } catch (err) {
    console.warn('Could not read .env file:', err.message);
  }
}

let GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
let GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';
let APP_URL = process.env.VDS_URL || process.env.APP_URL || '';

export const app = express();

app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function getAppBaseUrl(req) {
  const envUrl = process.env.VDS_URL || process.env.APP_URL || APP_URL;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

function getDesktopReleaseUrl() {
  return (
    process.env.DESKTOP_RELEASE_URL ||
    process.env.GITHUB_RELEASE_URL ||
    'https://github.com/sliterok/music-streaming/releases/latest'
  );
}

function getCookie(req, name) {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  const match = cookieHeader.match(new RegExp('(^|;\\s*)(' + name + ')=([^;]*)'));
  return match ? decodeURIComponent(match[3]) : null;
}

function parseYearValue(val) {
  if (val === null || val === undefined || val === '' || String(val).toLowerCase() === 'all') {
    return null;
  }
  const num = parseInt(val, 10);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function getUserActiveFilter(userId) {
  const settings = statements.getUserSettings(userId);
  let query = { conjunction: 'AND', groups: [] };
  let yearFrom = null;
  let yearTo = null;

  if (settings?.filter_json) {
    try {
      const parsed =
        typeof settings.filter_json === 'string'
          ? JSON.parse(settings.filter_json)
          : settings.filter_json;
      if (parsed) {
        query = normalizeGenreQuery(parsed.genreConstructor || parsed);
        yearFrom = parseYearValue(parsed.yearFrom);
        yearTo = parseYearValue(parsed.yearTo);
      }
    } catch {}
  }

  const flatGenres = [];
  for (const g of query.groups) {
    for (const item of g.genres) {
      if (!flatGenres.includes(item)) flatGenres.push(item);
    }
  }

  return {
    genreConstructor: query,
    genres: flatGenres,
    genreMode: query.groups[0]?.operator || 'OR',
    yearFrom,
    yearTo
  };
}

// Global CORS & Auth Middleware
app.use((req, res, next) => {
  const headerUser = req.headers['x-user-id'];
  const cookieUser = getCookie(req, 'radio_user_id');
  const queryUser = req.query.user_id;
  const rawId = headerUser || cookieUser || queryUser;
  let userId = rawId ? parseInt(rawId, 10) : null;

  if (!userId || isNaN(userId)) {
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, x-user-id, x-device-id');
  if (req.method === 'OPTIONS') return res.sendStatus(200);

  next();
});

// Public App Config (VDS mode + Desktop Release Download URL)
app.get('/api/config', (req, res) => {
  res.json({
    mode: 'vds',
    torrentTrafficOnVds: false,
    releaseDownloadUrl: getDesktopReleaseUrl()
  });
});

// Explicitly disable P2P streaming endpoints on VDS
app.get('/api/stream', (req, res) => {
  res.status(403).json({
    error: 'Audio P2P streaming runs locally in the Torrent Radio desktop app.',
    demoMode: true,
    releaseDownloadUrl: getDesktopReleaseUrl()
  });
});

app.get('/api/cover', (req, res) => {
  res.status(404).json({
    error: 'Cover extraction runs locally in the Torrent Radio desktop app.',
    demoMode: true
  });
});

// GITHUB OAUTH ROUTES
app.get('/auth/github', (req, res) => {
  if (!GITHUB_CLIENT_ID) {
    return res.redirect('/?auth_modal=setup');
  }
  const state = Math.random().toString(36).substring(2);
  const redirectUri = `${getAppBaseUrl(req)}/auth`;
  const authUrl = `https://github.com/login/oauth/authorize?client_id=${GITHUB_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=user:email&state=${state}`;
  res.redirect(authUrl);
});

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
    } catch {}
  }
  res.setHeader('Set-Cookie', `radio_user_id=${user.id}; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json({ success: true, user });
});

app.post('/api/auth/logout', (req, res) => {
  const guest = statements.createGuestUser();
  res.setHeader('Set-Cookie', `radio_user_id=${guest.id}; Path=/; Max-Age=31536000; SameSite=Lax`);
  res.json({ success: true, guestId: guest.id });
});

// MediaSession Artwork SVG Fallback Endpoint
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

// VDS User State & Demo Status Endpoint (zero P2P)
app.get('/api/status', (req, res) => {
  try {
    const settings = statements.getUserSettings(req.userId);
    const currentFilter = getUserActiveFilter(req.userId);

    let previewRelease = null;
    if (settings?.last_torrent_id) {
      previewRelease = statements.getTorrentById.get(settings.last_torrent_id) || null;
    }
    if (!previewRelease) {
      const picked = statements.pickRandomActiveBatch({
        limit: 1,
        genreConstructor: currentFilter.genreConstructor,
        yearFrom: currentFilter.yearFrom,
        yearTo: currentFilter.yearTo
      });
      previewRelease = picked[0] || null;
    }

    const isReleaseFav = previewRelease?.id
      ? statements.isReleaseFavorite(previewRelease.id, req.userId)
      : false;
    const previewFilename = settings?.last_filename || '';
    const isTrackFav =
      previewRelease?.title && previewFilename
        ? statements.isTrackFavorite(previewRelease.title, previewFilename, req.userId)
        : false;

    res.json({
      demoMode: true,
      dbId: previewRelease?.id ?? null,
      title: previewRelease?.title ?? 'Torrent Radio Catalog',
      releaseTitle: previewRelease?.title ?? '—',
      trackTitle: previewFilename || previewRelease?.title || 'Select a station or browse releases',
      trackArtist: 'Desktop App Required for P2P Playback',
      filename: previewFilename,
      magnet: previewRelease?.magnet ?? null,
      genre: previewRelease?.genre ?? null,
      year: previewRelease?.year ?? null,
      year_start: previewRelease?.year_start ?? previewRelease?.year ?? null,
      year_end: previewRelease?.year_end ?? previewRelease?.year ?? null,
      peers: 0,
      downloadSpeed: 0,
      progress: 0,
      nextTrackReady: false,
      isReleaseFavorite: isReleaseFav,
      isTrackFavorite: isTrackFav,
      currentFilter,
      volume: settings.volume ?? 0.9,
      playbackPosition: settings.playback_position ?? 0,
      playbackDuration: settings.playback_duration ?? 0,
      playbackState: settings.playback_state || 'paused',
      shuffleMode: settings.shuffle_mode || 'radio',
      activeDeviceId: settings.active_device_id || null,
      loopMode: settings.loop_mode || 'off',
      coverUrl: null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Catalog Candidate Picker for Local P2P Engine & Demo Preview
app.post('/api/catalog/pick', (req, res) => {
  try {
    const body = req.body || {};
    const hasExplicitFilter =
      body.genreConstructor !== undefined ||
      body.genres !== undefined ||
      body.genre !== undefined ||
      body.yearFrom !== undefined ||
      body.yearTo !== undefined ||
      body.year !== undefined;

    const activeFilter = getUserActiveFilter(req.userId);
    const filterParams = hasExplicitFilter
      ? {
          genreConstructor: body.genreConstructor,
          genres: body.genres,
          genre: body.genre,
          genreMode: body.genreMode,
          yearFrom: body.yearFrom,
          yearTo: body.yearTo,
          year: body.year
        }
      : {
          genreConstructor: activeFilter.genreConstructor,
          yearFrom: activeFilter.yearFrom,
          yearTo: activeFilter.yearTo
        };

    const releases = statements.pickRandomActiveBatch({
      ...filterParams,
      limit: body.limit || 8,
      excludeIds: Array.isArray(body.excludeIds) ? body.excludeIds : []
    });

    res.json({
      releases,
      currentFilter: activeFilter
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Filters & Constructor
app.get('/api/filters', (req, res) => {
  try {
    res.json({
      genres: statements.getDistinctGenres(),
      years: statements.getDistinctYears(),
      currentFilter: getUserActiveFilter(req.userId)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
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

app.post('/api/filter', (req, res) => {
  try {
    const { genreConstructor, genres, genre, genreMode, yearFrom, yearTo, year } = req.body || {};
    const query = normalizeGenreQuery(genreConstructor || { genres, genre, genreMode });

    let targetYearFrom = parseYearValue(yearFrom !== undefined ? yearFrom : year);
    let targetYearTo = parseYearValue(yearTo !== undefined ? yearTo : year);
    if (targetYearFrom !== null && targetYearTo !== null && targetYearFrom > targetYearTo) {
      const tmp = targetYearFrom;
      targetYearFrom = targetYearTo;
      targetYearTo = tmp;
    }

    const matching = statements.countMatching.get({
      genreConstructor: query,
      yearFrom: targetYearFrom,
      yearTo: targetYearTo
    });

    if (!matching || matching.count === 0) {
      return res.status(400).json({ error: 'No active releases found matching filter query.' });
    }

    const persistedFilter = {
      ...query,
      yearFrom: targetYearFrom,
      yearTo: targetYearTo
    };
    statements.updateUserSettings(req.userId, { filter_json: persistedFilter });

    const currentFilter = getUserActiveFilter(req.userId);
    res.json({
      success: true,
      matchingCount: matching.count,
      currentFilter
    });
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

app.post('/api/user/playback', (req, res) => {
  try {
    const {
      volume,
      position,
      duration,
      isPlaying,
      shuffle,
      shuffleMode,
      loopMode,
      deviceId,
      last_torrent_id,
      last_filename
    } = req.body || {};
    const activeDeviceId = deviceId || req.headers['x-device-id'] || undefined;

    const updates = {};
    if (volume !== undefined && volume !== null) updates.volume = volume;
    if (position !== undefined && position !== null) updates.playback_position = position;
    if (duration !== undefined && duration !== null) updates.playback_duration = duration;
    if (isPlaying !== undefined && isPlaying !== null) {
      updates.playback_state = isPlaying ? 'playing' : 'paused';
    }
    if (shuffleMode !== undefined && shuffleMode !== null) updates.shuffle_mode = shuffleMode;
    else if (shuffle !== undefined && shuffle !== null) updates.shuffle = shuffle;
    if (loopMode !== undefined && loopMode !== null) updates.loop_mode = loopMode;
    if (activeDeviceId !== undefined) updates.active_device_id = activeDeviceId;
    if (last_torrent_id !== undefined) updates.last_torrent_id = last_torrent_id;
    if (last_filename !== undefined) updates.last_filename = last_filename;

    const settings = statements.updateUserSettings(req.userId, updates);
    res.json({
      volume: settings.volume,
      playbackPosition: settings.playback_position,
      playbackDuration: settings.playback_duration,
      playbackState: settings.playback_state,
      shuffleMode: settings.shuffle_mode,
      loopMode: settings.loop_mode,
      activeDeviceId: settings.active_device_id
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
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
    if (!title || !filename) {
      return res.status(400).json({ error: 'Missing title or filename' });
    }

    const isFavorite = statements.toggleFavoriteTrack(
      {
        title,
        filename,
        genre: genre ?? null,
        year_start: year_start ?? null,
        year_end: year_end ?? null,
        torrent_id: torrent_id ?? null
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
    const id = parseInt(req.body?.id || req.body?.torrent_id, 10);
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

app.post('/api/user/history', (req, res) => {
  try {
    const { torrent_id, title, filename, genre, year_start, year_end } = req.body || {};
    const tid = parseInt(torrent_id, 10);
    if (!tid || !title || !filename) {
      return res.status(400).json({ error: 'Missing torrent_id, title, or filename' });
    }

    statements.markPlayed.run(Date.now(), tid);
    const info = statements.addUserHistory(req.userId, {
      torrent_id: tid,
      title,
      filename,
      genre: genre ?? null,
      year_start: year_start ?? null,
      year_end: year_end ?? null
    });
    statements.updateUserSettings(req.userId, {
      last_torrent_id: tid,
      last_filename: filename,
      playback_position: 0
    });

    res.json({
      success: true,
      historyId: Number(info.lastInsertRowid)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/user/history/prev', (req, res) => {
  try {
    const currentHistoryId = req.query.currentHistoryId
      ? parseInt(req.query.currentHistoryId, 10)
      : null;
    const prevItem = statements.getPreviousUserHistory(req.userId, currentHistoryId);
    if (!prevItem) {
      return res.status(404).json({ error: 'No previous track in history.' });
    }
    res.json({
      historyId: prevItem.id,
      filename: prevItem.filename,
      release: {
        id: prevItem.torrent_id,
        title: prevItem.release_title || prevItem.title,
        magnet: prevItem.magnet,
        genre: prevItem.release_genre ?? prevItem.genre,
        year: prevItem.release_year ?? prevItem.year_start,
        year_start: prevItem.release_year_start ?? prevItem.year_start,
        year_end: prevItem.release_year_end ?? prevItem.year_end
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Releases Manager & Cached File Lists (Zero P2P on VDS)
app.get('/api/releases', (req, res) => {
  try {
    const { page, limit, search, status, sortBy, order } = req.query;
    const result = statements.getReleases(
      {
        page,
        limit,
        search,
        status,
        sortBy,
        order
      },
      req.userId
    );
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

app.get('/api/releases/:id/files', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = statements.getFileList.get(id);
    if (!row) return res.status(404).json({ error: 'Release not found' });

    let files = [];
    let cached = false;
    if (row.file_list) {
      try {
        const parsed = JSON.parse(row.file_list);
        if (Array.isArray(parsed) && parsed.length > 0) {
          files = parsed;
          cached = true;
        }
      } catch {}
    }

    res.json({
      id,
      title: row.title,
      magnet: row.magnet,
      files,
      cached
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/releases/:id/files', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = statements.getTorrentById.get(id);
    if (!row) return res.status(404).json({ error: 'Release not found' });

    const rawFiles = req.body?.files;
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      return res.status(400).json({ error: 'Missing files list' });
    }

    const cleanFiles = rawFiles
      .slice(0, 600)
      .filter((f) => f && typeof f.name === 'string' && f.name.trim())
      .map((f) => ({
        name: String(f.name).slice(0, 500),
        path: String(f.path || f.name).slice(0, 800),
        length: Math.max(0, parseInt(f.length, 10) || 0)
      }));

    if (cleanFiles.length > 0) {
      statements.updateFileList.run(JSON.stringify(cleanFiles), id);
    }

    res.json({ success: true, id, count: cleanFiles.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/releases/:id/status', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { status } = req.body || {};
    if (!['active', 'banned', 'dead'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    statements.updateStatus.run(status, id);
    res.json({ success: true, id, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile && currentFile.toLowerCase() === invokedFile.toLowerCase()) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`[VDS Server] Web UI + Catalog + Auth running at http://localhost:${PORT} (zero torrent traffic)`);
  });
}
