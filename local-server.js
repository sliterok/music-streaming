import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mime from 'mime-types';
import { LocalP2PEngine } from './local-engine.js';

function loadDotEnvIfPresent() {
  if (!fs.existsSync('.env')) return;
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
  } catch {}
}

export function resolveVdsUrl(explicitUrl) {
  const raw = explicitUrl || process.env.VDS_URL || process.env.APP_URL || 'http://localhost:3000';
  return String(raw).trim().replace(/\/+$/, '');
}

function buildOriginMatcher(vdsUrl) {
  let primaryOrigin = 'http://localhost:3000';
  let parsed = null;
  try {
    parsed = new URL(vdsUrl);
    primaryOrigin = parsed.origin;
  } catch {}

  const allowed = new Set([primaryOrigin]);
  if (parsed && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    allowed.add(`${parsed.protocol}//localhost${portSuffix}`);
    allowed.add(`${parsed.protocol}//127.0.0.1${portSuffix}`);
  }

  return {
    primaryOrigin,
    resolveAllowedOrigin(requestOrigin) {
      if (!requestOrigin) return primaryOrigin;
      if (allowed.has(requestOrigin)) return requestOrigin;
      return null;
    }
  };
}

function verifyToken(provided, expected) {
  if (!provided || typeof provided !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/**
 * Starts the local 127.0.0.1 HTTP/BitTorrent bridge server.
 */
export async function startLocalP2PServer(options = {}) {
  const host = '127.0.0.1';
  const requestedPort = options.port !== undefined ? parseInt(options.port, 10) : 0;
  const token = options.token || crypto.randomBytes(24).toString('hex');
  const vdsUrl = resolveVdsUrl(options.vdsUrl);
  const originMatcher = buildOriginMatcher(vdsUrl);
  const engine = options.engine || new LocalP2PEngine();
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const reqOrigin = req.headers.origin;
    const matchedOrigin = originMatcher.resolveAllowedOrigin(reqOrigin);

    const corsOrigin = matchedOrigin || originMatcher.primaryOrigin;
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, X-Local-Token');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.setHeader('Vary', 'Origin');

    if (reqOrigin && !matchedOrigin) {
      return sendJson(res, 403, { error: 'Origin not permitted' });
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${host}`);
    } catch {
      return sendJson(res, 400, { error: 'Malformed request URL' });
    }

    const providedToken = req.headers['x-local-token'] || parsedUrl.searchParams.get('token');
    if (!verifyToken(String(providedToken || ''), token)) {
      return sendJson(res, 401, { error: 'Invalid or missing local bridge token' });
    }

    const route = parsedUrl.pathname;

    try {
      if (req.method === 'GET' && route === '/health') {
        return sendJson(res, 200, {
          ok: true,
          mode: 'local-p2p',
          runtime: typeof Bun !== 'undefined' ? 'bun' : 'node',
          allowedOrigin: originMatcher.primaryOrigin
        });
      }

      if (req.method === 'GET' && route === '/status') {
        return sendJson(res, 200, engine.getStatus());
      }

      if (req.method === 'GET' && route === '/current/files') {
        return sendJson(res, 200, engine.getCurrentFiles());
      }

      if (req.method === 'POST' && route === '/candidates') {
        const body = await readJsonBody(req);
        const status = engine.enqueueCandidates(body.releases || [], {
          replace: Boolean(body.replace),
          shuffleMode: body.shuffleMode,
          loopMode: body.loopMode
        });
        return sendJson(res, 200, status);
      }

      if (req.method === 'POST' && route === '/modes') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, engine.setPlaybackModes(body));
      }

      if (req.method === 'POST' && route === '/skip') {
        const status = await engine.skip();
        return sendJson(res, 200, status);
      }

      if (req.method === 'POST' && route === '/play') {
        const body = await readJsonBody(req);
        const status = await engine.playReleaseTrack({
          release: body.release,
          filename: body.filename || null
        });
        return sendJson(res, 200, status);
      }

      if (req.method === 'POST' && route === '/inspect') {
        const body = await readJsonBody(req);
        const data = await engine.inspectRelease({ release: body.release });
        return sendJson(res, 200, data);
      }

      if (req.method === 'POST' && route === '/ack') {
        const body = await readJsonBody(req);
        engine.ackEvents(body);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && route === '/cover') {
        const torrentId = parsedUrl.searchParams.get('torrentId');
        const slotId = parsedUrl.searchParams.get('slotId');
        const folder = parsedUrl.searchParams.get('f');
        const cover = await engine.getCoverArt(torrentId, slotId, folder);
        if (!cover || !cover.buffer) {
          return sendJson(res, 404, { error: 'No cover art found' });
        }
        res.writeHead(200, {
          'Content-Type': cover.mime || 'image/jpeg',
          'Content-Length': cover.buffer.length,
          'Cache-Control': 'private, max-age=3600'
        });
        res.end(cover.buffer);
        return;
      }

      if (req.method === 'GET' && route === '/stream') {
        const slotId = parsedUrl.searchParams.get('slotId');
        const slot = engine.getSlotForStream(slotId);
        if (!slot || !slot.file || slot.torrent?.destroyed || slot.file.destroyed) {
          return sendJson(res, 503, { error: 'Stream not ready' });
        }

        const file = slot.file;
        const totalSize = file.length;
        const contentType = mime.lookup(file.name) || 'audio/mpeg';
        const range = req.headers.range;

        if (range) {
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? Math.min(parseInt(parts[1], 10), totalSize - 1) : totalSize - 1;

          if (isNaN(start) || start >= totalSize || end < start) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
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
            console.warn('[Local Stream Error]', err.message);
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
          res.on('close', () => {
            try { stream.destroy(); } catch {}
          });
          stream.pipe(res);
          return;
        }

        res.writeHead(200, {
          'Content-Length': totalSize,
          'Accept-Ranges': 'bytes',
          'Content-Type': contentType,
          'Cache-Control': 'no-store'
        });

        const stream = file.createReadStream();
        stream.on('error', (err) => {
          console.warn('[Local Stream Error]', err.message);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        res.on('close', () => {
          try { stream.destroy(); } catch {}
        });
        stream.pipe(res);
        return;
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      console.warn(`[Local P2P Route Error] ${req.method} ${route}:`, err.message);
      if (!res.headersSent) {
        return sendJson(res, 500, { error: err.message });
      }
      res.end();
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const separator = vdsUrl.includes('?') ? '&' : '?';
  const launchUrl = `${vdsUrl}${separator}port=${actualPort}&token=${encodeURIComponent(token)}`;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const socket of sockets) {
      try { socket.destroy(); } catch {}
    }
    sockets.clear();
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await engine.destroy();
  }

  return {
    host,
    port: actualPort,
    token,
    vdsUrl,
    launchUrl,
    engine,
    server,
    close
  };
}

const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile && currentFile.toLowerCase() === invokedFile.toLowerCase()) {
  loadDotEnvIfPresent();
  const port = process.env.LOCAL_PORT ? parseInt(process.env.LOCAL_PORT, 10) : 0;
  const vdsUrl = resolveVdsUrl(process.argv[2]);

  startLocalP2PServer({ port, vdsUrl })
    .then((instance) => {
      const runtimeName = typeof Bun !== 'undefined' ? `Bun ${Bun.version}` : `Node ${process.version}`;
      console.log(`[Local P2P Streamer] Running under ${runtimeName}`);
      console.log(`[Local P2P Streamer] Listening on http://${instance.host}:${instance.port}`);
      console.log(`[Local P2P Streamer] Allowed VDS Origin: ${instance.vdsUrl}`);
      console.log(`[Local P2P Streamer] Open in browser to test local bridge:\n  ${instance.launchUrl}`);

      const shutdown = async () => {
        console.log('\n[Local P2P Streamer] Shutting down...');
        await instance.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[Local P2P Streamer Fatal]', err);
      process.exit(1);
    });
}
