import WebTorrent from 'webtorrent';
import MemoryChunkStore from 'memory-chunk-store';
import path from 'node:path';
import * as mm from 'music-metadata';

export const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.ogg', '.flac', '.opus', '.wav']);
export const MAX_FILE_BYTES = 500 * 1024 * 1024; // 500 MB cap
const METADATA_TIMEOUT_MS = 12_000;
const FIRST_FILE_DATA_TIMEOUT_MS = 20_000;

export function scoreCoverFile(file, trackDir = '') {
  const name = (file.name || '').toLowerCase();
  const rawPath = (file.path || file.name || '').replace(/\\/g, '/').toLowerCase();
  const fileDir = path.dirname(rawPath);
  let score = 0;

  if (trackDir && trackDir !== '.') {
    if (fileDir === trackDir || fileDir.endsWith('/' + trackDir) || trackDir.endsWith('/' + fileDir)) {
      score += 500;
    } else if (!fileDir || fileDir === '.' || fileDir === '') {
      score += 100;
    } else {
      score -= 300;
    }
  } else if (!fileDir || fileDir === '.' || fileDir === '') {
    score += 100;
  }

  const isFront = /\bfront\b|_front\b|-front\b|\(front\)/i.test(name) || /front/i.test(name);
  const isBack = /\b(back|rear|inlay|inside|tray|spine|booklet|matrix|disc|cd\d*|label|scan)\b/i.test(name) ||
                 /back|rear|inlay|inside|tray|spine|booklet/i.test(name);

  if (isFront && !isBack) score += 250;
  if (isBack) score -= 400;

  if (/\bcover\b|_cover\b|-cover\b|\(cover\)/i.test(name) && !isBack) score += 90;
  else if (/cover/i.test(name) && !isBack) score += 45;

  if (/\bfolder\b|_folder\b|-folder\b/i.test(name) && !isBack) score += 80;
  else if (/folder/i.test(name) && !isBack) score += 40;

  if (/\b(album|artwork|art)\b/i.test(name) && !isBack) score += 35;

  if (file.length >= 25 * 1024 && file.length <= 8 * 1024 * 1024) score += 20;
  if (/thumb|mini|small/i.test(name)) score -= 150;

  return score;
}

export const PUBLIC_UDP_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.filemail.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.coppersurfer.tk:6969/announce'
];

export function enhanceMagnet(magnet) {
  if (!magnet || typeof magnet !== 'string') return magnet;
  let m = magnet;
  for (const tr of PUBLIC_UDP_TRACKERS) {
    if (!m.includes(encodeURIComponent(tr))) {
      m += '&tr=' + encodeURIComponent(tr);
    }
  }
  return m;
}

export function cleanFilenameDate(str) {
  if (!str || typeof str !== 'string') return str || '';
  let s = str;
  s = s.replace(/\s*[\(\[]\s*(?:(?:19\d{2}|20\d{2})[-./_]\d{1,2}(?:[-./_]\d{1,2})?|\d{1,2}[-./_]\d{1,2}[-./_](?:19\d{2}|20\d{2}))\s*[\)\]]/gi, '');
  s = s.replace(/(?:\s*[-–]\s*|\s+)\b(?:(?:19\d{2}|20\d{2})[-./_]\d{1,2}(?:[-./_]\d{1,2})?|\d{1,2}[-./_]\d{1,2}[-./_](?:19\d{2}|20\d{2}))\b/gi, '');
  s = s.replace(/\s*[\(\[]\s*[\)\]]/g, '');
  s = s.replace(/\s*[-–]\s*$/, '');
  return s.trim();
}

export function parseTrackFilename(filename, defaultArtist = '') {
  if (!filename || typeof filename !== 'string') {
    return { title: 'Unknown Track', artist: defaultArtist || '' };
  }
  let base = path.basename(filename, path.extname(filename));
  base = base.replace(/_/g, ' ').trim();
  base = base.replace(/^\s*\d{1,4}\s*[-–.]\s*/, '');
  base = base.replace(/^\s*\d{1,4}\s+/, '');
  base = cleanFilenameDate(base);

  let fallbackArtist = defaultArtist || '';
  if (fallbackArtist && fallbackArtist.includes(' - ')) {
    const parts = fallbackArtist.split(/\s*[-–]\s*/);
    if (parts.length > 1 && parts[0].trim()) {
      fallbackArtist = parts[0].trim();
    }
  }

  let sepMatch = base.match(/^(.+?)\s+[-–]\s+(.+)$/);
  if (!sepMatch) {
    sepMatch = base.match(/^([^\d].*?)\s*[-–]\s*(.+)$/);
  }
  if (sepMatch) {
    return {
      artist: sepMatch[1].trim() || fallbackArtist || '',
      title: sepMatch[2].trim() || base
    };
  }

  const atMatch = base.match(/^(.+?)\s*@\s*(.+)$/);
  if (atMatch) {
    return {
      artist: atMatch[1].trim() || fallbackArtist || '',
      title: atMatch[2].trim() || base
    };
  }

  return {
    artist: fallbackArtist || '',
    title: base
  };
}

export function pickTrackFromCandidates(candidates, options = {}) {
  if (!candidates || candidates.length === 0) return null;

  candidates.sort((a, b) =>
    (a.path || a.name).localeCompare(b.path || b.name, undefined, { numeric: true, sensitivity: 'base' })
  );

  if (options.preferredFilename) {
    const found = candidates.find(
      (f) => f.name === options.preferredFilename || f.path === options.preferredFilename
    );
    if (found) return found;
  }

  const shuffleMode = options.shuffleMode || 'radio';
  const loopMode = options.loopMode || 'off';

  if (shuffleMode === 'radio') {
    return candidates[Math.floor(Math.random() * candidates.length)];
  }

  if (shuffleMode === 'release_shuffle') {
    let unplayed = candidates;
    if (options.avoidFiles && options.avoidFiles.size > 0) {
      unplayed = candidates.filter((f) => !options.avoidFiles.has(f.name) && !options.avoidFiles.has(f.path));
    }
    if (unplayed.length > 0) {
      return unplayed[Math.floor(Math.random() * unplayed.length)];
    }
    if (loopMode === 'release') {
      if (options.onResetPlayed) options.onResetPlayed();
      return candidates[Math.floor(Math.random() * candidates.length)];
    }
    return null;
  }

  if (options.currentFilename) {
    const currentIndex = candidates.findIndex(
      (f) => f.name === options.currentFilename || f.path === options.currentFilename
    );
    if (currentIndex >= 0) {
      if (currentIndex + 1 < candidates.length) {
        return candidates[currentIndex + 1];
      }
      if (loopMode === 'release') {
        return candidates[0];
      }
      return null;
    }
  }

  return candidates[0];
}

/**
 * Stateless/in-memory local P2P BitTorrent streaming engine.
 * Owns zero SQLite databases and makes zero requests to the VDS.
 */
export class LocalP2PEngine {
  constructor() {
    this.client = new WebTorrent({
      torrentPort: 0,
      dhtPort: 0,
      dht: true
    });

    this.currentSlot = null;
    this.nextSlot = null;
    this.retiredSlots = new Map();
    this.allSlots = new Map();
    this.retireTimers = new Set();
    this.coverCache = new Map();
    this.slotCounter = 0;

    this.candidateQueue = [];
    this.releaseFilesPlayed = new Set();
    this.shuffleMode = 'radio';
    this.loopMode = 'off';

    this.isPrefetching = false;
    this.loadingCurrentPromise = null;
    this.isDestroyed = false;
    this.lastError = null;

    // Outbox events synced back to VDS by the browser UI
    this.deadReleaseIds = new Set();
    this.discoveredFiles = new Map(); // torrentId -> files[]

    this.client.on('error', (err) => {
      console.error('[Local WebTorrent Error]', err.message);
    });
  }

  normalizeRelease(raw) {
    if (!raw || typeof raw.magnet !== 'string' || !raw.magnet.startsWith('magnet:?')) {
      return null;
    }
    return {
      id: raw.id ? parseInt(raw.id, 10) : null,
      title: raw.title || 'Unknown Release',
      magnet: raw.magnet,
      genre: raw.genre ?? null,
      year: raw.year ?? null,
      year_start: raw.year_start ?? raw.year ?? null,
      year_end: raw.year_end ?? raw.year ?? null
    };
  }

  enqueueCandidates(releases = [], options = {}) {
    if (this.isDestroyed) return this.getStatus();

    if (options.shuffleMode && ['radio', 'release_shuffle', 'sequential'].includes(options.shuffleMode)) {
      this.shuffleMode = options.shuffleMode;
    }
    if (options.loopMode && ['off', 'release', 'track'].includes(options.loopMode)) {
      this.loopMode = options.loopMode;
    }

    if (options.replace) {
      this.candidateQueue = [];
      if (this.nextSlot) {
        this.destroySlot(this.nextSlot);
        this.nextSlot = null;
      }
    }

    const existingKeys = new Set(
      this.candidateQueue.map((r) => (r.id ? `id:${r.id}` : `m:${r.magnet}`))
    );
    if (this.currentSlot) {
      existingKeys.add(this.currentSlot.dbId ? `id:${this.currentSlot.dbId}` : `m:${this.currentSlot.rawMagnet}`);
    }
    if (this.nextSlot) {
      existingKeys.add(this.nextSlot.dbId ? `id:${this.nextSlot.dbId}` : `m:${this.nextSlot.rawMagnet}`);
    }

    if (Array.isArray(releases)) {
      for (const item of releases) {
        const clean = this.normalizeRelease(item);
        if (!clean) continue;
        const key = clean.id ? `id:${clean.id}` : `m:${clean.magnet}`;
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          this.candidateQueue.push(clean);
        }
      }
    }

    if (!this.currentSlot && !this.loadingCurrentPromise && this.candidateQueue.length > 0) {
      this.ensureCurrentSlot().catch((err) => {
        this.lastError = err.message;
        console.warn('[Local Engine] Initial slot load failed:', err.message);
      });
    } else if (this.currentSlot && !this.nextSlot && !this.isPrefetching) {
      this.prefetchNext();
    }

    return this.getStatus();
  }

  setPlaybackModes({ shuffleMode, loopMode } = {}) {
    let shuffleChanged = false;
    if (shuffleMode && ['radio', 'release_shuffle', 'sequential'].includes(shuffleMode)) {
      if (this.shuffleMode !== shuffleMode) {
        this.shuffleMode = shuffleMode;
        shuffleChanged = true;
      }
    }
    if (loopMode && ['off', 'release', 'track'].includes(loopMode)) {
      this.loopMode = loopMode;
    }

    if (shuffleChanged && this.nextSlot) {
      this.destroySlot(this.nextSlot);
      this.nextSlot = null;
      this.prefetchNext();
    }

    return this.getStatus();
  }

  async ensureCurrentSlot() {
    if (this.currentSlot) return this.currentSlot;
    if (this.loadingCurrentPromise) return await this.loadingCurrentPromise;

    this.loadingCurrentPromise = (async () => {
      try {
        const slot = await this.prepareNextSlot();
        this.currentSlot = slot;
        this.lastError = null;
        if (slot?.filename) {
          this.releaseFilesPlayed.add(slot.filename);
        }
        this.prefetchNext();
        return slot;
      } finally {
        this.loadingCurrentPromise = null;
      }
    })();

    return await this.loadingCurrentPromise;
  }

  prefetchNext() {
    if (this.isDestroyed || this.isPrefetching || this.nextSlot) return;
    if (
      this.shuffleMode === 'radio' &&
      this.candidateQueue.length === 0
    ) {
      return;
    }

    this.isPrefetching = true;
    this.prepareNextSlot()
      .then((slot) => {
        if (this.isDestroyed || !slot) return;
        if (!this.currentSlot) {
          this.currentSlot = slot;
          this.prefetchNext();
        } else if (!this.nextSlot) {
          this.nextSlot = slot;
          console.log(`[Local Prefetch Ready] ${slot.title} -> ${slot.filename}`);
        } else {
          this.destroySlot(slot);
        }
      })
      .catch((err) => {
        console.warn('[Local Prefetch Skipped]', err.message);
      })
      .finally(() => {
        this.isPrefetching = false;
      });
  }

  async skip() {
    if (this.currentSlot) {
      this.destroySlot(this.currentSlot);
      this.currentSlot = null;
    }

    if (this.nextSlot) {
      this.currentSlot = this.nextSlot;
      this.nextSlot = null;
      this.lastError = null;
      if (this.currentSlot?.filename) {
        this.releaseFilesPlayed.add(this.currentSlot.filename);
      }
      this.prefetchNext();
      return this.getStatus();
    }

    await this.ensureCurrentSlot();
    return this.getStatus();
  }

  async playReleaseTrack({ release, filename = null } = {}) {
    const cleanRelease = this.normalizeRelease(release);
    if (!cleanRelease) {
      throw new Error('Missing or invalid release magnet');
    }

    if (this.nextSlot) {
      this.destroySlot(this.nextSlot);
      this.nextSlot = null;
    }

    const isSameTorrent =
      this.currentSlot &&
      this.currentSlot.torrent &&
      !this.currentSlot.torrent.destroyed &&
      ((cleanRelease.id && this.currentSlot.dbId === cleanRelease.id) ||
        this.currentSlot.rawMagnet === cleanRelease.magnet);

    const oldSlot = this.currentSlot;
    if (!isSameTorrent && oldSlot) {
      this.destroySlot(oldSlot);
      this.currentSlot = null;
      this.releaseFilesPlayed.clear();
    }

    const newSlot = await this.loadTorrentTrack(cleanRelease, {
      preferredFilename: filename
    });

    if (!newSlot) {
      throw new Error('Could not select track in release');
    }

    if (isSameTorrent && oldSlot && oldSlot !== newSlot) {
      this.destroySlot(oldSlot);
    }

    this.currentSlot = newSlot;
    this.lastError = null;
    if (newSlot.filename) {
      this.releaseFilesPlayed.add(newSlot.filename);
    }

    this.prefetchNext();
    return this.getStatus();
  }

  async prepareNextSlot(attempt = 1) {
    if (this.isDestroyed) throw new Error('Engine destroyed');
    if (attempt > 30) {
      throw new Error('Exceeded max consecutive dead torrent retries');
    }

    const shuffleMode = this.shuffleMode || 'radio';

    // 1. Sequential mode within active release
    if (shuffleMode === 'sequential' && this.currentSlot?.release && this.currentSlot?.filename) {
      try {
        const slot = await this.loadTorrentTrack(this.currentSlot.release, {
          currentFilename: this.currentSlot.filename,
          shuffleMode: 'sequential',
          loopMode: this.loopMode
        });
        if (slot) return slot;
      } catch (err) {
        console.warn('[Local Sequential Load Failed]', err.message);
      }
    }

    // 2. Release shuffle mode within active release
    if (shuffleMode === 'release_shuffle' && this.currentSlot?.release) {
      try {
        const slot = await this.loadTorrentTrack(this.currentSlot.release, {
          avoidFiles: this.releaseFilesPlayed,
          shuffleMode: 'release_shuffle',
          loopMode: this.loopMode,
          onResetPlayed: () => this.releaseFilesPlayed.clear()
        });
        if (slot) {
          this.releaseFilesPlayed.add(slot.filename);
          return slot;
        }
        this.releaseFilesPlayed.clear();
      } catch (err) {
        console.warn('[Local Release Shuffle Failed]', err.message);
        this.releaseFilesPlayed.clear();
      }
    }

    // 3. Pop next candidate release supplied by Web UI
    const candidate = this.candidateQueue.shift();
    if (!candidate) {
      throw new Error('Waiting for candidate releases from catalog');
    }

    try {
      const slot = await this.loadTorrentTrack(candidate, {
        shuffleMode,
        loopMode: this.loopMode
      });
      if (slot && shuffleMode === 'release_shuffle') {
        this.releaseFilesPlayed.clear();
        this.releaseFilesPlayed.add(slot.filename);
      }
      return slot;
    } catch (err) {
      console.warn(`[Local Dead/Skipped] "${candidate.title}" (${err.message})`);
      if (candidate.id) {
        this.deadReleaseIds.add(candidate.id);
      }
      if (this.candidateQueue.length === 0) {
        throw err;
      }
      return await this.prepareNextSlot(attempt + 1);
    }
  }

  findReusableTorrent(release) {
    if (!release) return null;
    for (const slot of [this.currentSlot, this.nextSlot]) {
      if (!slot || !slot.torrent || slot.torrent.destroyed) continue;
      if ((release.id && slot.dbId === release.id) || slot.rawMagnet === release.magnet) {
        return slot.torrent;
      }
    }
    return null;
  }

  async loadTorrentTrack(release, options = {}) {
    const existingTorrent = this.findReusableTorrent(release);
    if (existingTorrent && existingTorrent.files && existingTorrent.files.length > 0) {
      const candidates = existingTorrent.files.filter((f) => {
        const ext = path.extname(f.name).toLowerCase();
        return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
      });

      if (candidates.length > 0) {
        const picked = pickTrackFromCandidates(candidates, options);
        if (!picked) return null;

        picked.select();
        if (picked._startPiece !== undefined && picked._endPiece !== undefined) {
          const headerEnd = Math.min(picked._startPiece + 2, picked._endPiece);
          existingTorrent.select(picked._startPiece, headerEnd, 1);
        }

        const parsed = parseTrackFilename(picked.name, release.title);
        const slot = {
          id: ++this.slotCounter,
          dbId: release.id,
          release,
          rawMagnet: release.magnet,
          title: release.title,
          releaseTitle: release.title,
          trackTitle: parsed.title,
          trackArtist: parsed.artist,
          genre: release.genre ?? null,
          year: release.year ?? null,
          year_start: release.year_start ?? release.year ?? null,
          year_end: release.year_end ?? release.year ?? null,
          torrent: existingTorrent,
          file: picked,
          filename: picked.name
        };
        this.allSlots.set(slot.id, slot);
        this.extractCover(slot).catch(() => {});
        return slot;
      }
    }

    const magnet = enhanceMagnet(release.magnet);
    const prev = await this.client.get(magnet);
    if (prev && !prev.destroyed && !this.isTorrentInUse(prev)) {
      await new Promise((resolve) => prev.destroy({ destroyStore: true }, () => resolve()));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let metadataTimer = null;
      let dataTimer = null;

      const torrent = this.client.add(magnet, {
        store: MemoryChunkStore,
        deselect: true
      });

      const failAndCleanup = (reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(metadataTimer);
        clearTimeout(dataTimer);
        if (torrent.destroyed) {
          reject(new Error(reason));
        } else {
          torrent.destroy({ destroyStore: true }, () => reject(new Error(reason)));
        }
      };

      metadataTimer = setTimeout(() => {
        failAndCleanup(`Timeout waiting for metadata (${METADATA_TIMEOUT_MS / 1000}s)`);
      }, METADATA_TIMEOUT_MS);

      torrent.on('error', (err) => failAndCleanup(err.message));

      torrent.once('ready', () => {
        if (settled) return;
        clearTimeout(metadataTimer);

        if (torrent.pieces.length > 0) {
          torrent.deselect(0, torrent.pieces.length - 1, false);
        }

        const candidates = torrent.files.filter((f) => {
          const ext = path.extname(f.name).toLowerCase();
          return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
        });

        if (candidates.length === 0) {
          return failAndCleanup('No valid audio tracks under 500MB');
        }

        if (release.id) {
          const audioList = candidates.map((f) => ({ name: f.name, path: f.path, length: f.length }));
          this.discoveredFiles.set(release.id, audioList);
        }

        const selectedFile = pickTrackFromCandidates(candidates, options);
        if (!selectedFile) {
          settled = true;
          clearTimeout(dataTimer);
          if (!this.isTorrentInUse(torrent)) {
            torrent.destroy({ destroyStore: true }, () => resolve(null));
          } else {
            resolve(null);
          }
          return;
        }

        selectedFile.select();
        if (selectedFile._startPiece !== undefined && selectedFile._endPiece !== undefined) {
          const headerEnd = Math.min(selectedFile._startPiece + 2, selectedFile._endPiece);
          torrent.select(selectedFile._startPiece, headerEnd, 1);
        }

        const parsed = parseTrackFilename(selectedFile.name, release.title);
        const resultSlot = {
          id: ++this.slotCounter,
          dbId: release.id,
          release,
          rawMagnet: release.magnet,
          title: release.title,
          releaseTitle: release.title,
          trackTitle: parsed.title,
          trackArtist: parsed.artist,
          genre: release.genre ?? null,
          year: release.year ?? null,
          year_start: release.year_start ?? release.year ?? null,
          year_end: release.year_end ?? release.year ?? null,
          torrent,
          file: selectedFile,
          filename: selectedFile.name
        };
        this.allSlots.set(resultSlot.id, resultSlot);
        this.extractCover(resultSlot).catch(() => {});

        if (selectedFile.downloaded > 0) {
          settled = true;
          resolve(resultSlot);
          return;
        }

        dataTimer = setTimeout(() => {
          this.allSlots.delete(resultSlot.id);
          failAndCleanup(`Timeout waiting for first file data (${FIRST_FILE_DATA_TIMEOUT_MS / 1000}s)`);
        }, FIRST_FILE_DATA_TIMEOUT_MS);

        const onDownload = () => {
          if (settled) return;
          settled = true;
          clearTimeout(dataTimer);
          torrent.removeListener('download', onDownload);
          resolve(resultSlot);
        };

        torrent.on('download', onDownload);
      });
    });
  }

  isTorrentInUse(torrent) {
    if (!torrent) return false;
    return this.currentSlot?.torrent === torrent || this.nextSlot?.torrent === torrent;
  }

  destroySlot(slot) {
    if (!slot || !slot.torrent) return;
    this.retiredSlots.set(slot.id, slot);
    const timer = setTimeout(() => {
      this.retireTimers.delete(timer);
      this.retiredSlots.delete(slot.id);
      this.allSlots.delete(slot.id);
      if (slot.torrent && !slot.torrent.destroyed && !this.isTorrentInUse(slot.torrent)) {
        slot.torrent.destroy({ destroyStore: true }, () => {});
      }
    }, 20_000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.retireTimers.add(timer);
  }

  getSlotForStream(slotId = null) {
    if (slotId) {
      const idNum = parseInt(slotId, 10);
      if (this.currentSlot?.id === idNum) return this.currentSlot;
      if (this.nextSlot?.id === idNum) return this.nextSlot;
      if (this.retiredSlots.has(idNum)) return this.retiredSlots.get(idNum);
      if (this.allSlots.has(idNum)) return this.allSlots.get(idNum);
    }
    return this.currentSlot;
  }

  getCurrentFiles() {
    const slot = this.currentSlot;
    if (!slot) return { id: null, title: null, magnet: null, files: [] };

    let files = [];
    if (slot.torrent?.files) {
      files = slot.torrent.files
        .filter((f) => {
          const ext = path.extname(f.name).toLowerCase();
          return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
        })
        .map((f) => ({
          name: f.name,
          path: f.path,
          length: f.length,
          isPlaying: f.name === slot.filename
        }));
    }

    files.sort((a, b) =>
      (a.path || a.name).localeCompare(b.path || b.name, undefined, { numeric: true, sensitivity: 'base' })
    );

    return {
      id: slot.dbId,
      title: slot.title,
      magnet: slot.rawMagnet,
      files
    };
  }

  async inspectRelease({ release } = {}) {
    const clean = this.normalizeRelease(release);
    if (!clean) throw new Error('Invalid release magnet');

    const activeTorrent = this.findReusableTorrent(clean);
    if (activeTorrent?.files?.length > 0) {
      const list = activeTorrent.files
        .filter((f) => {
          const ext = path.extname(f.name).toLowerCase();
          return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
        })
        .map((f) => ({ name: f.name, path: f.path, length: f.length }));
      if (clean.id && list.length > 0) this.discoveredFiles.set(clean.id, list);
      return { id: clean.id, title: clean.title, magnet: clean.magnet, files: list };
    }

    if (clean.id && this.discoveredFiles.has(clean.id)) {
      return {
        id: clean.id,
        title: clean.title,
        magnet: clean.magnet,
        files: this.discoveredFiles.get(clean.id)
      };
    }

    const magnet = enhanceMagnet(clean.magnet);
    const existing = await this.client.get(magnet);
    if (existing && !existing.destroyed && existing.files?.length > 0) {
      const list = existing.files
        .filter((f) => {
          const ext = path.extname(f.name).toLowerCase();
          return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
        })
        .map((f) => ({ name: f.name, path: f.path, length: f.length }));
      if (clean.id && list.length > 0) this.discoveredFiles.set(clean.id, list);
      return { id: clean.id, title: clean.title, magnet: clean.magnet, files: list };
    }

    return new Promise((resolve, reject) => {
      let done = false;
      const torrent = this.client.add(magnet, {
        store: MemoryChunkStore,
        deselect: true
      });

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        if (!torrent.destroyed && !this.isTorrentInUse(torrent)) {
          torrent.destroy({ destroyStore: true }, () => {});
        }
        reject(new Error('Timeout fetching release tracklist from BitTorrent swarm'));
      }, METADATA_TIMEOUT_MS);

      torrent.once('ready', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);

        const audioFiles = torrent.files
          .filter((f) => {
            const ext = path.extname(f.name).toLowerCase();
            return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
          })
          .map((f) => ({ name: f.name, path: f.path, length: f.length }));

        if (!this.isTorrentInUse(torrent)) {
          torrent.destroy({ destroyStore: true }, () => {});
        }

        if (clean.id && audioFiles.length > 0) {
          this.discoveredFiles.set(clean.id, audioFiles);
        }

        resolve({
          id: clean.id,
          title: clean.title,
          magnet: clean.magnet,
          files: audioFiles
        });
      });

      torrent.on('error', (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  setCoverCache(key, result) {
    if (!key || !result) return;
    if (this.coverCache.size >= 150) {
      const oldest = this.coverCache.keys().next().value;
      this.coverCache.delete(oldest);
    }
    this.coverCache.set(key, result);
  }

  getCoverCache(key) {
    if (!key || !this.coverCache.has(key)) return null;
    const result = this.coverCache.get(key);
    this.coverCache.delete(key);
    this.coverCache.set(key, result);
    return result;
  }

  async getCoverArt(torrentId, slotId = null, folder = null) {
    const tId = parseInt(torrentId, 10) || 0;
    const sId = parseInt(slotId, 10) || 0;
    if (!tId && !sId) return null;

    const keyPrefix = tId || `slot_${sId}`;
    const cleanFolder = folder ? folder.replace(/\\/g, '/').toLowerCase() : '';
    const folderKey = cleanFolder && cleanFolder !== '.' ? `${keyPrefix}:${cleanFolder}` : `${keyPrefix}:root`;

    const cached = this.getCoverCache(folderKey) || this.getCoverCache(`${keyPrefix}:root`) || this.getCoverCache(`${keyPrefix}`);
    if (cached) return cached;

    let slot = sId ? this.allSlots.get(sId) : null;
    if (!slot && tId) {
      for (const s of this.allSlots.values()) {
        if (s.dbId === tId && s.torrent && !s.torrent.destroyed) {
          slot = s;
          break;
        }
      }
    }

    if (!slot || !slot.torrent) return null;

    if (!slot.torrent.files) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        slot.torrent.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    return await this.extractCover(slot);
  }

  async extractCover(slot) {
    if (!slot || !slot.torrent) return null;
    if (slot.coverPromise) return await slot.coverPromise;

    slot.coverPromise = (async () => {
      const keyPrefix = slot.dbId || `slot_${slot.id}`;
      const currentTrackPath = slot.file ? (slot.file.path || slot.file.name) : '';
      const trackDir = currentTrackPath ? path.dirname(currentTrackPath).replace(/\\/g, '/').toLowerCase() : '';
      const folderKey = trackDir && trackDir !== '.' ? `${keyPrefix}:${trackDir}` : `${keyPrefix}:root`;

      const cached = this.getCoverCache(folderKey) || this.getCoverCache(`${keyPrefix}:root`) || this.getCoverCache(`${keyPrefix}`);
      if (cached) return cached;

      const imageFiles = slot.torrent.files
        ? slot.torrent.files.filter((f) => {
            const ext = path.extname(f.name).toLowerCase();
            return ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) && f.length > 0 && f.length < 15 * 1024 * 1024;
          })
        : [];

      if (imageFiles.length > 0) {
        const scored = imageFiles.map((img) => ({
          file: img,
          score: scoreCoverFile(img, trackDir)
        }));
        scored.sort((a, b) => b.score - a.score);

        const best = scored[0];
        if (best && best.score > -150) {
          const imgFile = best.file;
          try {
            imgFile.select();
            const buffer = await new Promise((resolve) => {
              const chunks = [];
              const stream = imgFile.createReadStream();
              const timer = setTimeout(() => {
                try { stream.destroy(); } catch {}
                resolve(null);
              }, 6000);
              stream.on('data', (c) => chunks.push(c));
              stream.on('end', () => {
                clearTimeout(timer);
                resolve(Buffer.concat(chunks));
              });
              stream.on('error', () => {
                clearTimeout(timer);
                resolve(null);
              });
            });

            if (buffer && buffer.length > 0) {
              const ext = path.extname(imgFile.name).toLowerCase();
              const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
              const result = { mime, buffer };
              this.setCoverCache(folderKey, result);
              this.setCoverCache(`${keyPrefix}:root`, result);
              this.setCoverCache(`${keyPrefix}`, result);
              return result;
            }
          } catch {}
        }
      }

      if (slot.file) {
        try {
          slot.file.select();
          const stream = slot.file.createReadStream({
            start: 0,
            end: Math.min(slot.file.length - 1, 3 * 1024 * 1024)
          });

          const metadata = await Promise.race([
            mm.parseStream(
              stream,
              {
                mimeType: slot.file.name.endsWith('.flac') ? 'audio/flac' : 'audio/mpeg',
                size: slot.file.length
              },
              { duration: false, skipPostHeaders: true }
            ),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
          ]);

          if (metadata.common?.title) {
            slot.trackTitle = cleanFilenameDate(metadata.common.title);
          }
          if (metadata.common?.artist) {
            slot.trackArtist = metadata.common.artist;
          } else if (metadata.common?.title) {
            const parsedFromTitle = parseTrackFilename(metadata.common.title, slot.trackArtist);
            if (parsedFromTitle.artist && parsedFromTitle.title !== metadata.common.title) {
              slot.trackArtist = parsedFromTitle.artist;
              slot.trackTitle = parsedFromTitle.title;
            }
          }

          if (metadata.common?.picture && metadata.common.picture.length > 0) {
            const pic = metadata.common.picture[0];
            const mime = pic.format || 'image/jpeg';
            const buffer = Buffer.from(pic.data);
            const result = { mime, buffer };
            this.setCoverCache(folderKey, result);
            this.setCoverCache(`${keyPrefix}`, result);
            return result;
          }
        } catch {}
      }

      return null;
    })();

    return await slot.coverPromise;
  }

  ackEvents({ deadReleaseIds = [], discoveredTorrentIds = [] } = {}) {
    if (Array.isArray(deadReleaseIds)) {
      for (const id of deadReleaseIds) {
        this.deadReleaseIds.delete(parseInt(id, 10));
      }
    }
    if (Array.isArray(discoveredTorrentIds)) {
      for (const id of discoveredTorrentIds) {
        this.discoveredFiles.delete(parseInt(id, 10));
      }
    }
  }

  getStatus() {
    const slot = this.currentSlot;
    const isInitializing = Boolean(this.loadingCurrentPromise) || (!slot && this.candidateQueue.length > 0);
    const trackPath = slot?.file ? (slot.file.path || slot.file.name) : '';
    const trackDir = trackPath ? path.dirname(trackPath).replace(/\\/g, '/') : '';

    const discovered = [];
    for (const [torrentId, files] of this.discoveredFiles.entries()) {
      discovered.push({ torrentId, files });
    }

    return {
      slotId: slot?.id ?? null,
      dbId: slot?.dbId ?? null,
      title: slot?.title ?? (isInitializing ? 'Connecting to BitTorrent swarm...' : 'Idle'),
      releaseTitle: slot?.releaseTitle || slot?.title || '—',
      trackTitle: slot?.trackTitle || slot?.filename || (isInitializing ? 'Connecting to radio stream...' : 'Idle'),
      trackArtist: slot?.trackArtist || '—',
      filename: slot?.filename ?? '',
      magnet: slot?.rawMagnet ?? null,
      genre: slot?.genre ?? null,
      year: slot?.year ?? null,
      year_start: slot?.year_start ?? slot?.year ?? null,
      year_end: slot?.year_end ?? slot?.year ?? null,
      peers: slot?.torrent?.numPeers ?? 0,
      downloadSpeed: slot?.torrent?.downloadSpeed ?? 0,
      progress: slot?.file ? Math.round(slot.file.progress * 100) : 0,
      nextTrackReady: Boolean(this.nextSlot),
      isInitializing,
      candidateCount: this.candidateQueue.length,
      shuffleMode: this.shuffleMode,
      loopMode: this.loopMode,
      trackDir,
      hasSlot: Boolean(slot),
      lastError: this.lastError,
      events: {
        deadReleaseIds: Array.from(this.deadReleaseIds),
        discoveredFiles: discovered
      }
    };
  }

  async destroy() {
    if (this.isDestroyed) return;
    this.isDestroyed = true;

    for (const timer of this.retireTimers) {
      clearTimeout(timer);
    }
    this.retireTimers.clear();
    this.retiredSlots.clear();
    this.allSlots.clear();
    this.candidateQueue = [];
    this.currentSlot = null;
    this.nextSlot = null;

    await new Promise((resolve) => {
      try {
        this.client.destroy(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
