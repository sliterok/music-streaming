import WebTorrent from 'webtorrent';
import MemoryChunkStore from 'memory-chunk-store';
import path from 'node:path';
import fs from 'node:fs';
import * as mm from 'music-metadata';
import { statements, normalizeGenreQuery } from './db.js';

const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.ogg', '.flac', '.opus', '.wav']);
const MAX_FILE_BYTES = 500 * 1024 * 1024; // 500 MB cap
const METADATA_TIMEOUT_MS = 12_000;
const FIRST_FILE_DATA_TIMEOUT_MS = 20_000;

export function scoreCoverFile(file, trackDir = '') {
  const name = (file.name || '').toLowerCase();
  const rawPath = (file.path || file.name || '').replace(/\\/g, '/').toLowerCase();
  const fileDir = path.dirname(rawPath);
  let score = 0;

  // 1. Directory Proximity
  if (trackDir && trackDir !== '.') {
    if (fileDir === trackDir || fileDir.endsWith('/' + trackDir) || trackDir.endsWith('/' + fileDir)) {
      score += 500;
    } else if (!fileDir || fileDir === '.' || fileDir === '') {
      score += 100; // In root folder
    } else {
      score -= 300; // In a different subfolder
    }
  } else {
    if (!fileDir || fileDir === '.' || fileDir === '') {
      score += 100;
    }
  }

  // 2. Front vs Back / Secondary Keywords
  const isFront = /\bfront\b|_front\b|-front\b|\(front\)/i.test(name) || /front/i.test(name);
  const isBack = /\b(back|rear|inlay|inside|tray|spine|booklet|matrix|disc|cd\d*|label|scan)\b/i.test(name) ||
                 /back|rear|inlay|inside|tray|spine|booklet/i.test(name);

  if (isFront && !isBack) {
    score += 250;
  }
  if (isBack) {
    score -= 400;
  }

  if (/\bcover\b|_cover\b|-cover\b|\(cover\)/i.test(name) && !isBack) score += 90;
  else if (/cover/i.test(name) && !isBack) score += 45;

  if (/\bfolder\b|_folder\b|-folder\b/i.test(name) && !isBack) score += 80;
  else if (/folder/i.test(name) && !isBack) score += 40;

  if (/\b(album|artwork|art)\b/i.test(name) && !isBack) score += 35;

  // File size sanity check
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
  // 1. Bracketed or parenthesized dates: (2010-03-21), [2010.03.21], (21-03-2010), (2010-03)
  s = s.replace(/\s*[\(\[]\s*(?:(?:19\d{2}|20\d{2})[-./_]\d{1,2}(?:[-./_]\d{1,2})?|\d{1,2}[-./_]\d{1,2}[-./_](?:19\d{2}|20\d{2}))\s*[\)\]]/gi, '');
  // 2. Bare dates with dash/space prefix: - 2010-03-21, 2010-03-21
  s = s.replace(/(?:\s*[-–]\s*|\s+)\b(?:(?:19\d{2}|20\d{2})[-./_]\d{1,2}(?:[-./_]\d{1,2})?|\d{1,2}[-./_]\d{1,2}[-./_](?:19\d{2}|20\d{2}))\b/gi, '');
  // 3. Clean empty parens/brackets
  s = s.replace(/\s*[\(\[]\s*[\)\]]/g, '');
  // 4. Clean trailing dashes if date was at end: 'Artist - Track - ' -> 'Artist - Track'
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

  // 1. Dash separator: prioritize standard ' - ' surrounded by whitespace, or non-digit boundary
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

  // 2. Fallback to @ separator if no dash was found (e.g. 'Artist @ Event')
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

  // Natural sort by file path / name so tracks play in order
  candidates.sort((a, b) =>
    (a.path || a.name).localeCompare(b.path || b.name, undefined, { numeric: true, sensitivity: 'base' })
  );

  // 1. Preferred track (e.g. user selected track)
  if (options.preferredFilename) {
    const found = candidates.find(
      (f) => f.name === options.preferredFilename || f.path === options.preferredFilename
    );
    if (found) return found;
  }

  const session = options.session;
  const shuffleMode = options.shuffleMode || session?.shuffleMode || 'radio';
  const loopMode = options.loopMode || session?.loopMode || 'off'; // 'off' | 'release' | 'track'

  // Radio mode: every track is from random torrent (random track from this torrent)
  if (shuffleMode === 'radio') {
    return candidates[Math.floor(Math.random() * candidates.length)];
  }

  // Release Shuffle mode: shuffle tracks inside this release
  if (shuffleMode === 'release_shuffle') {
    let unplayed = candidates;
    if (options.avoidFiles && options.avoidFiles.size > 0) {
      unplayed = candidates.filter((f) => !options.avoidFiles.has(f.name) && !options.avoidFiles.has(f.path));
    }
    if (unplayed.length > 0) {
      return unplayed[Math.floor(Math.random() * unplayed.length)];
    }
    // All tracks played in this release
    if (loopMode === 'release') {
      if (session?.releaseFilesPlayed) session.releaseFilesPlayed.clear();
      return candidates[Math.floor(Math.random() * candidates.length)];
    }
    // Release finished: return null to advance to next torrent
    return null;
  }

  // Sequential mode: play tracks 1..N in order
  if (options.currentFilename) {
    const currentIndex = candidates.findIndex(
      (f) => f.name === options.currentFilename || f.path === options.currentFilename
    );
    if (currentIndex >= 0) {
      if (currentIndex + 1 < candidates.length) {
        return candidates[currentIndex + 1];
      }
      // Reached the end of the release
      if (loopMode === 'release') {
        return candidates[0]; // Loop back to Track 1
      }
      // Release finished: return null to advance to next torrent
      return null;
    }
  }

  return candidates[0];
}

export class UserPlaybackSession {
  constructor(userId, engine) {
    this.userId = parseInt(userId, 10) || 1;
    this.engine = engine;
    this.currentSlot = null;
    this.nextSlot = null;
    this.isPrefetching = false;
    this.isInitializing = true;
    this.releaseFilesPlayed = new Set();
    this.currentHistoryId = null;
    this.lastActive = Date.now();
    this.retiredSlots = new Map();
    this.initPromise = null;

    // Load persisted settings from database
    const settings = statements.getUserSettings(this.userId);
    let filter = {
      genreConstructor: { conjunction: 'AND', groups: [] },
      genres: [],
      genreMode: 'OR',
      yearFrom: null,
      yearTo: null
    };
    if (settings?.filter_json) {
      try {
        const parsed = typeof settings.filter_json === 'string'
          ? JSON.parse(settings.filter_json)
          : settings.filter_json;
        filter = {
          genreConstructor: parsed,
          genres: [],
          genreMode: 'OR',
          yearFrom: parsed.yearFrom || null,
          yearTo: parsed.yearTo || null
        };
      } catch {}
    }
    this.currentFilter = filter;
    this.volume = settings?.volume !== undefined && settings?.volume !== null ? Number(settings.volume) : 0.9;
    this.playbackPosition = Number(settings?.playback_position) || 0;
    this.playbackDuration = Number(settings?.playback_duration) || 0;
    this.playbackState = settings?.playback_state || 'paused';
    this.shuffleMode = settings?.shuffle_mode || (settings?.shuffle ? 'radio' : 'sequential');
    this.activeDeviceId = settings?.active_device_id || null;
    this.loopMode = settings?.loop_mode || 'off'; // 'off' | 'release' | 'track'
    this.playbackUpdatedAt = Date.now();
  }

  getCurrentPlaybackPosition() {
    if (this.playbackState === 'playing') {
      const elapsed = Math.max(0, (Date.now() - this.playbackUpdatedAt) / 1000);
      const pos = this.playbackPosition + elapsed;
      if (this.playbackDuration > 0 && pos >= this.playbackDuration) {
        return this.playbackDuration;
      }
      return Math.round(pos * 10) / 10;
    }
    return Math.round(this.playbackPosition * 10) / 10;
  }

  updatePlaybackState({ volume, position, duration, isPlaying, shuffleMode, shuffle, loopMode, deviceId } = {}) {
    this.lastActive = Date.now();
    let changed = false;
    const updates = {};

    if (deviceId !== undefined && deviceId !== null) {
      this.activeDeviceId = String(deviceId);
      updates.active_device_id = this.activeDeviceId;
      changed = true;
    }
    if (volume !== undefined && volume !== null) {
      this.volume = Math.max(0, Math.min(1, Number(volume)));
      updates.volume = this.volume;
      changed = true;
    }
    if (position !== undefined && position !== null) {
      this.playbackPosition = Math.max(0, Number(position));
      this.playbackUpdatedAt = Date.now();
      updates.playback_position = this.playbackPosition;
      changed = true;
    }
    if (duration !== undefined && duration !== null) {
      this.playbackDuration = Math.max(0, Number(duration));
      updates.playback_duration = this.playbackDuration;
      changed = true;
    }
    if (isPlaying !== undefined && isPlaying !== null) {
      const nextState = isPlaying ? 'playing' : 'paused';
      if (this.playbackState !== nextState) {
        this.playbackState = nextState;
        this.playbackUpdatedAt = Date.now();
        updates.playback_state = this.playbackState;
        changed = true;
      }
      if (isPlaying && deviceId) {
        this.activeDeviceId = String(deviceId);
        updates.active_device_id = this.activeDeviceId;
        changed = true;
      }
    }
    if (shuffleMode !== undefined && shuffleMode !== null) {
      if (['radio', 'release_shuffle', 'sequential'].includes(shuffleMode)) {
        if (this.shuffleMode !== shuffleMode) {
          this.shuffleMode = shuffleMode;
          updates.shuffle_mode = this.shuffleMode;
          updates.shuffle = this.shuffleMode === 'sequential' ? 0 : 1;
          changed = true;
          // Invalidate prefetch when shuffle mode changes
          if (this.nextSlot) {
            this.engine.destroySlot(this.nextSlot, this);
            this.nextSlot = null;
            this.prefetchNext();
          }
        }
      }
    } else if (shuffle !== undefined && shuffle !== null) {
      const nextMode = shuffle ? 'radio' : 'sequential';
      if (this.shuffleMode !== nextMode) {
        this.shuffleMode = nextMode;
        updates.shuffle_mode = this.shuffleMode;
        updates.shuffle = shuffle ? 1 : 0;
        changed = true;
        if (this.nextSlot) {
          this.engine.destroySlot(this.nextSlot, this);
          this.nextSlot = null;
          this.prefetchNext();
        }
      }
    }
    if (loopMode !== undefined && loopMode !== null) {
      if (['off', 'release', 'track'].includes(loopMode)) {
        if (this.loopMode !== loopMode) {
          this.loopMode = loopMode;
          updates.loop_mode = this.loopMode;
          changed = true;
        }
      }
    }

    if (changed) {
      statements.updateUserSettings(this.userId, updates);
    }

    return this.getStatus();
  }

  async init() {
    this.isInitializing = true;
    try {
      this.currentSlot = await this.engine.prepareSlotForSession(this);
      this.recordHistory(this.currentSlot);
      this.prefetchNext();
    } finally {
      this.isInitializing = false;
    }
  }

  prefetchNext() {
    if (this.isPrefetching || this.nextSlot) return;
    this.isPrefetching = true;

    this.engine.prepareSlotForSession(this)
      .then((slot) => {
        this.nextSlot = slot;
        console.log(`[User ${this.userId} Prefetch Ready] ${slot.title} -> ${slot.filename}`);
      })
      .catch((err) => {
        console.error(`[User ${this.userId} Prefetch Failed]`, err.message);
      })
      .finally(() => {
        this.isPrefetching = false;
      });
  }

  recordHistory(slot) {
    if (!slot) return;
    try {
      const info = statements.addUserHistory(this.userId, {
        torrent_id: slot.dbId,
        title: slot.title,
        filename: slot.filename,
        genre: slot.genre ?? null,
        year_start: slot.year_start ?? slot.year ?? null,
        year_end: slot.year_end ?? slot.year ?? null
      });
      this.currentHistoryId = info.lastInsertRowid;
      this.playbackPosition = 0;
      this.playbackUpdatedAt = Date.now();
      statements.updateUserSettings(this.userId, {
        last_torrent_id: slot.dbId,
        last_filename: slot.filename,
        playback_position: 0
      });
    } catch (err) {
      console.error(`[User ${this.userId} History Record Error]`, err.message);
    }
  }

  getSlotForStream(slotId = null) {
    this.lastActive = Date.now();
    if (slotId) {
      const idNum = parseInt(slotId, 10);
      if (this.currentSlot?.id === idNum) return this.currentSlot;
      if (this.nextSlot?.id === idNum) return this.nextSlot;
      if (this.retiredSlots.has(idNum)) return this.retiredSlots.get(idNum);
    }
    return this.currentSlot;
  }

  async skip(banCurrent = false, deviceId = null) {
    this.lastActive = Date.now();
    if (deviceId) {
      this.activeDeviceId = String(deviceId);
      statements.updateUserSettings(this.userId, { active_device_id: this.activeDeviceId });
    }
    if (this.currentSlot) {
      if (banCurrent) {
        statements.updateStatus.run('banned', this.currentSlot.dbId);
        console.log(`[User ${this.userId} Banned] ${this.currentSlot.title}`);
        this.releaseFilesPlayed.clear();
      }
      this.engine.destroySlot(this.currentSlot, this);
      this.currentSlot = null;
    }

    if (this.nextSlot) {
      this.currentSlot = this.nextSlot;
      this.nextSlot = null;
      this.recordHistory(this.currentSlot);
      this.prefetchNext();
    } else {
      this.currentSlot = await this.engine.prepareSlotForSession(this);
      this.recordHistory(this.currentSlot);
      this.prefetchNext();
    }

    return this.getStatus();
  }

  async prev(deviceId = null) {
    this.lastActive = Date.now();
    if (deviceId) {
      this.activeDeviceId = String(deviceId);
      statements.updateUserSettings(this.userId, { active_device_id: this.activeDeviceId });
    }

    // If in Sequential Mode, try playing the previous track from the current release
    if (this.shuffleMode === 'sequential' && this.currentSlot?.dbId && this.currentSlot?.filename) {
      try {
        const files = await this.engine.inspectTorrentFiles(this.currentSlot.dbId);
        if (files && files.length > 0) {
          files.sort((a, b) =>
            (a.path || a.name).localeCompare(b.path || b.name, undefined, { numeric: true, sensitivity: 'base' })
          );
          const idx = files.findIndex(
            (f) => f.name === this.currentSlot.filename || f.path === this.currentSlot.filename
          );
          if (idx > 0) {
            return await this.playSpecificTrack({
              torrentId: this.currentSlot.dbId,
              filename: files[idx - 1].name,
              isPrev: true,
              deviceId: this.activeDeviceId
            });
          }
        }
      } catch (err) {
        console.warn(`[User ${this.userId} Prev Tracklist Error]`, err.message);
      }
    }

    const prevItem = statements.getPreviousUserHistory(this.userId, this.currentHistoryId);
    if (!prevItem) {
      throw new Error('No previous track in history.');
    }

    return await this.playSpecificTrack({
      torrentId: prevItem.torrent_id,
      filename: prevItem.filename,
      isPrev: true,
      historyId: prevItem.id,
      deviceId: this.activeDeviceId
    });
  }

  async playSpecificTrack({
    torrentId,
    filename = null,
    isPrev = false,
    historyId = null,
    deviceId = null
  } = {}) {
    this.lastActive = Date.now();
    const row = statements.getTorrentById.get(torrentId);
    if (!row) {
      throw new Error(`Torrent with ID ${torrentId} not found.`);
    }

    if (deviceId) {
      this.activeDeviceId = String(deviceId);
      statements.updateUserSettings(this.userId, { active_device_id: this.activeDeviceId });
    }

    // Invalidate prefetch
    if (this.nextSlot) {
      this.engine.destroySlot(this.nextSlot, this);
      this.nextSlot = null;
    }

    const isSameTorrent = this.currentSlot?.dbId === torrentId && this.currentSlot?.torrent && !this.currentSlot.torrent.destroyed;
    const oldSlot = this.currentSlot;

    // Only destroy slot before loading if changing to a completely different torrent
    if (!isSameTorrent && oldSlot) {
      this.engine.destroySlot(oldSlot, this);
      this.currentSlot = null;
      this.releaseFilesPlayed.clear();
    }

    const newSlot = await this.engine.loadTorrentTrack(row, { preferredFilename: filename });

    // Clean up old slot if switching within the same torrent
    if (isSameTorrent && oldSlot && oldSlot !== newSlot) {
      this.engine.destroySlot(oldSlot, this);
    }

    this.currentSlot = newSlot;
    if (this.currentSlot?.filename) {
      this.releaseFilesPlayed.add(this.currentSlot.filename);
    }

    if (isPrev && historyId) {
      this.currentHistoryId = historyId;
    } else {
      this.recordHistory(this.currentSlot);
    }

    this.prefetchNext();
    return this.getStatus();
  }

  togglePinRelease() {
    return this.getStatus();
  }

  async setFilter({
    genreConstructor = null,
    genres = null,
    genre = null,
    genreMode = 'OR',
    yearFrom = null,
    yearTo = null,
    year = null
  } = {}) {
    this.lastActive = Date.now();
    const query = normalizeGenreQuery(genreConstructor || { genres, genre, genreMode });

    const parseYear = (val) => {
      if (val === null || val === undefined || val === '' || String(val).toLowerCase() === 'all') {
        return null;
      }
      const num = parseInt(val, 10);
      return Number.isInteger(num) && num > 0 ? num : null;
    };

    let targetYearFrom = parseYear(yearFrom !== undefined ? yearFrom : year);
    let targetYearTo = parseYear(yearTo !== undefined ? yearTo : year);

    if (targetYearFrom !== null && targetYearTo !== null && targetYearFrom > targetYearTo) {
      const tmp = targetYearFrom;
      targetYearFrom = targetYearTo;
      targetYearTo = tmp;
    }

    // Pre-check if at least 1 torrent matches requested filter
    const matching = statements.countMatching.get({
      genreConstructor: query,
      yearFrom: targetYearFrom,
      yearTo: targetYearTo
    });

    if (!matching || matching.count === 0) {
      throw new Error('No active releases found matching filter query.');
    }

    const flatGenres = [];
    for (const g of query.groups) {
      for (const item of g.genres) {
        if (!flatGenres.includes(item)) flatGenres.push(item);
      }
    }

    const previousFilter = { ...this.currentFilter };
    this.currentFilter = {
      genreConstructor: query,
      genres: flatGenres,
      genreMode: query.groups[0]?.operator || 'OR',
      yearFrom: targetYearFrom,
      yearTo: targetYearTo
    };

    statements.updateUserSettings(this.userId, { filter_json: query });

    console.log(
      `[User ${this.userId}] Filter changed: ${query.groups.length} groups, years=${targetYearFrom ?? 'any'}-${targetYearTo ?? 'any'} (${matching.count} matches)`
    );

    this.releaseFilesPlayed.clear();

    if (this.nextSlot) {
      this.engine.destroySlot(this.nextSlot, this);
      this.nextSlot = null;
    }

    try {
      return await this.skip(false);
    } catch (err) {
      console.error(`[User ${this.userId}] Failed to apply new filter, rolling back:`, err.message);
      this.currentFilter = previousFilter;
      throw err;
    }
  }

  getCurrentReleaseFiles() {
    this.lastActive = Date.now();
    const slot = this.currentSlot;
    if (!slot?.dbId) return { id: null, title: null, magnet: null, files: [] };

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
          isPlaying: f.name === slot.filename,
          isFavorite: statements.isTrackFavorite(slot.title, f.name, this.userId)
        }));
    } else {
      const row = statements.getTorrentById.get(slot.dbId);
      if (row?.file_list) {
        try {
          files = JSON.parse(row.file_list).map((f) => ({
            ...f,
            isPlaying: f.name === slot.filename,
            isFavorite: statements.isTrackFavorite(slot.title, f.name, this.userId)
          }));
        } catch {}
      }
    }

    files.sort((a, b) =>
      (a.path || a.name).localeCompare(b.path || b.name, undefined, { numeric: true, sensitivity: 'base' })
    );

    const magnet = slot.dbId ? (statements.getTorrentById.get(slot.dbId)?.magnet || null) : null;
    return { id: slot.dbId, title: slot.title, magnet, files };
  }

  getStatus() {
    this.lastActive = Date.now();
    const slot = this.currentSlot;
    const isReleaseFav = slot?.dbId
      ? statements.isReleaseFavorite(slot.dbId, this.userId)
      : false;
    const isTrackFav =
      slot?.title && slot?.filename
        ? statements.isTrackFavorite(slot.title, slot.filename, this.userId)
        : false;
    const magnet = slot?.dbId ? (statements.getTorrentById.get(slot.dbId)?.magnet || null) : null;

    return {
      slotId: slot?.id ?? null,
      dbId: slot?.dbId ?? null,
      title: slot?.title ?? (this.isInitializing ? 'Connecting to BitTorrent swarm...' : 'Idle'),
      releaseTitle: slot?.releaseTitle || slot?.title || '—',
      trackTitle: slot?.trackTitle || slot?.filename || (this.isInitializing ? 'Connecting to radio stream...' : 'Idle'),
      trackArtist: slot?.trackArtist || '—',
      filename: slot?.filename ?? '',
      magnet,
      genre: slot?.genre ?? null,
      year: slot?.year ?? null,
      year_start: slot?.year_start ?? slot?.year ?? null,
      year_end: slot?.year_end ?? slot?.year ?? null,
      peers: slot?.torrent?.numPeers ?? 0,
      downloadSpeed: slot?.torrent?.downloadSpeed ?? 0,
      progress: slot?.file ? Math.round(slot.file.progress * 100) : 0,
      nextTrackReady: Boolean(this.nextSlot),
      isReleaseFavorite: isReleaseFav,
      isTrackFavorite: isTrackFav,
      currentFilter: this.currentFilter,
      currentHistoryId: this.currentHistoryId,
      volume: this.volume,
      playbackPosition: this.getCurrentPlaybackPosition(),
      playbackDuration: this.playbackDuration,
      playbackState: this.playbackState,
      shuffleMode: this.shuffleMode,
      activeDeviceId: this.activeDeviceId,
      loopMode: this.loopMode,
      coverUrl: slot?.dbId
        ? (() => {
            const trackPath = slot.file ? (slot.file.path || slot.file.name) : '';
            const trackDir = trackPath ? path.dirname(trackPath).replace(/\\/g, '/') : '';
            return `/api/cover?torrentId=${slot.dbId}&slotId=${slot.id}&f=${encodeURIComponent(trackDir)}`;
          })()
        : null
    };
  }

  destroy() {
    if (this.currentSlot) {
      this.engine.destroySlot(this.currentSlot, this);
      this.currentSlot = null;
    }
    if (this.nextSlot) {
      this.engine.destroySlot(this.nextSlot, this);
      this.nextSlot = null;
    }
  }
}

export class RadioEngine {
  constructor() {
    this.client = new WebTorrent({
      torrentPort: 0,
      dhtPort: 0,
      dht: true
    });
    this.userSessions = new Map();
    this.allSlots = new Map();
    this.coverCache = new Map();
    this.slotCounter = 0;

    this.client.on('error', (err) => {
      console.error('[WebTorrent Client Error]', err.message);
    });

    // Cleanup idle sessions every 10 minutes
    setInterval(() => this.cleanupIdleSessions(), 10 * 60 * 1000);
  }

  async init() {
    const { count } = statements.countActive.get();
    if (count === 0) {
      throw new Error('No active torrents in SQLite. Run "npm run import" first.');
    }
    console.log(`[Engine] Initializing multi-user engine with ${count} active torrents...`);
    // Pre-initialize default session (User 1)
    await this.getOrCreateSession(1);
  }

  async getOrCreateSession(userId = 1) {
    const uid = parseInt(userId, 10) || 1;
    let session = this.userSessions.get(uid);
    if (!session) {
      session = new UserPlaybackSession(uid, this);
      this.userSessions.set(uid, session);
      session.initPromise = session.init().catch((err) => {
        console.error(`[User ${uid}] Session init error:`, err.message);
      });
    }
    session.lastActive = Date.now();
    if (session.initPromise) {
      await session.initPromise;
      session.initPromise = null;
    }
    return session;
  }

  cleanupIdleSessions() {
    const now = Date.now();
    const IDLE_LIMIT = 30 * 60 * 1000; // 30 minutes
    for (const [uid, session] of this.userSessions.entries()) {
      if (uid !== 1 && now - session.lastActive > IDLE_LIMIT) {
        console.log(`[Engine] Evicting idle session for User ${uid}`);
        session.destroy();
        this.userSessions.delete(uid);
      }
    }
  }

  getSlotForStream(slotId = null, userId = null) {
    if (slotId) {
      const idNum = parseInt(slotId, 10);
      if (this.allSlots.has(idNum)) return this.allSlots.get(idNum);
    }
    if (userId) {
      const session = this.userSessions.get(parseInt(userId, 10));
      if (session) return session.getSlotForStream(slotId);
    }
    const defaultSession = this.userSessions.get(1);
    return defaultSession ? defaultSession.getSlotForStream(slotId) : null;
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
    const tId = parseInt(torrentId, 10);
    if (!tId && !slotId) return null;

    const cleanFolder = folder ? folder.replace(/\\/g, '/').toLowerCase() : '';
    const folderKey = (cleanFolder && cleanFolder !== '.') ? `${tId}:${cleanFolder}` : `${tId}:root`;

    const cached = this.getCoverCache(folderKey) || this.getCoverCache(`${tId}:root`) || this.getCoverCache(`${tId}`);
    if (cached) {
      return cached;
    }

    let slot = null;
    if (slotId) {
      slot = this.allSlots.get(parseInt(slotId, 10));
    }
    if (!slot && tId) {
      for (const s of this.allSlots.values()) {
        if (s.dbId === tId && s.torrent && !s.torrent.destroyed) {
          slot = s;
          break;
        }
      }
    }

    if (!slot || !slot.torrent) return null;

    if (!slot.torrent.files && !slot.metadataReady) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        slot.torrent.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    if (slot.coverPromise) {
      return await slot.coverPromise;
    }

    return await this.extractCover(slot);
  }

  async extractCover(slot) {
    if (!slot || !slot.torrent) return null;
    if (slot.coverPromise) return await slot.coverPromise;

    slot.coverPromise = (async () => {
      const tId = slot.dbId;
      const currentTrackPath = slot.file ? (slot.file.path || slot.file.name) : '';
      const trackDir = currentTrackPath ? path.dirname(currentTrackPath).replace(/\\/g, '/').toLowerCase() : '';
      const folderKey = (trackDir && trackDir !== '.') ? `${tId}:${trackDir}` : `${tId}:root`;

      const cached = this.getCoverCache(folderKey) || this.getCoverCache(`${tId}:root`) || this.getCoverCache(`${tId}`);
      if (cached) return cached;

      // 1. Check standalone image files in torrent
      const imageFiles = slot.torrent.files ? slot.torrent.files.filter((f) => {
        const ext = path.extname(f.name).toLowerCase();
        return ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) && f.length > 0 && f.length < 15 * 1024 * 1024;
      }) : [];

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
              const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
              const result = { mime, buffer };
              if (tId) {
                this.setCoverCache(folderKey, result);
                this.setCoverCache(`${tId}:root`, result);
                this.setCoverCache(`${tId}`, result);
              }
              return result;
            }
          } catch (err) {
            console.warn(`[Cover Art] Failed to read image file "${imgFile.name}":`, err.message);
          }
        }
      }

      // 2. Check embedded ID3/FLAC metadata picture in slot.file
      if (slot.file) {
        try {
          slot.file.select();
          const stream = slot.file.createReadStream({
            start: 0,
            end: Math.min(slot.file.length - 1, 3 * 1024 * 1024)
          });

          const metadata = await Promise.race([
            mm.parseStream(stream, {
              mimeType: slot.file.name.endsWith('.flac') ? 'audio/flac' : 'audio/mpeg',
              size: slot.file.length
            }, { duration: false, skipPostHeaders: true }),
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
            if (tId) {
              this.setCoverCache(folderKey, result);
              this.setCoverCache(`${tId}`, result);
            }
            return result;
          }
        } catch (err) {
          // Embedded metadata parsing failed or timed out
        }
      }

      return null;
    })();

    return await slot.coverPromise;
  }

  // Delegation helpers accepting userId
  async getStatus(userId = 1) {
    const session = await this.getOrCreateSession(userId);
    return session.getStatus();
  }

  async skip(banCurrent = false, userId = 1, deviceId = null) {
    const session = await this.getOrCreateSession(userId);
    return await session.skip(banCurrent, deviceId);
  }

  async prev(userId = 1, deviceId = null) {
    const session = await this.getOrCreateSession(userId);
    return await session.prev(deviceId);
  }

  async playSpecificTrack(params = {}, userId = 1) {
    const session = await this.getOrCreateSession(userId);
    return await session.playSpecificTrack(params);
  }

  async togglePinRelease(targetTorrentId = null, userId = 1) {
    const session = await this.getOrCreateSession(userId);
    return session.togglePinRelease(targetTorrentId ? parseInt(targetTorrentId, 10) : null);
  }

  async setFilter(params = {}, userId = 1) {
    const session = await this.getOrCreateSession(userId);
    return await session.setFilter(params);
  }

  async getCurrentReleaseFiles(userId = 1) {
    const session = await this.getOrCreateSession(userId);
    return session.getCurrentReleaseFiles();
  }

  async updatePlaybackState(userId = 1, state = {}) {
    const session = await this.getOrCreateSession(userId);
    return session.updatePlaybackState(state);
  }

  async prepareSlotForSession(session, attempt = 1) {
    if (attempt > 30) {
      throw new Error('Exceeded max consecutive dead torrent retries.');
    }

    const shuffleMode = session.shuffleMode || 'radio';

    // 1. SEQUENTIAL MODE: play release tracks in order from track 1 to end
    if (shuffleMode === 'sequential' && session.currentSlot?.dbId && session.currentSlot?.filename) {
      const row = statements.getTorrentById.get(session.currentSlot.dbId);
      if (row && row.status === 'active') {
        try {
          const slot = await this.loadTorrentTrack(row, {
            currentFilename: session.currentSlot.filename,
            shuffleMode: 'sequential',
            loopMode: session.loopMode,
            session
          });
          if (slot) {
            return slot;
          }
          console.log(`[User ${session.userId}] Sequential album "${row.title}" complete. Advancing to next release.`);
        } catch (err) {
          console.warn(`[User ${session.userId} Sequential track load failed]`, err.message);
        }
      }
    }

    // 2. RELEASE SHUFFLE MODE: shuffle tracks inside current release
    if (shuffleMode === 'release_shuffle' && session.currentSlot?.dbId) {
      const row = statements.getTorrentById.get(session.currentSlot.dbId);
      if (row && row.status === 'active') {
        try {
          const slot = await this.loadTorrentTrack(row, {
            avoidFiles: session.releaseFilesPlayed,
            shuffleMode: 'release_shuffle',
            loopMode: session.loopMode,
            session
          });
          if (slot) {
            session.releaseFilesPlayed.add(slot.filename);
            return slot;
          }
          console.log(`[User ${session.userId}] Release shuffle "${row.title}" complete. Advancing to next release.`);
          session.releaseFilesPlayed.clear();
        } catch (err) {
          console.warn(`[User ${session.userId} Release shuffle track load failed]`, err.message);
          session.releaseFilesPlayed.clear();
        }
      }
    }

    // 3. ADVANCE TO NEXT RELEASE UNDER ACTIVE FILTER (Radio mode or when release finishes)
    const currentId = session.currentSlot?.dbId ?? 0;
    const nextId = session.nextSlot?.dbId ?? 0;
    const row = statements.pickRandomActive.get({
      excludeId1: currentId,
      excludeId2: nextId,
      genreConstructor: session.currentFilter.genreConstructor,
      yearFrom: session.currentFilter.yearFrom,
      yearTo: session.currentFilter.yearTo
    });

    if (!row) {
      throw new Error('No active torrents found matching active filter.');
    }

    statements.markPlayed.run(Date.now(), row.id);

    try {
      const slot = await this.loadTorrentTrack(row, {
        shuffleMode,
        session
      });
      if (slot && shuffleMode === 'release_shuffle') {
        session.releaseFilesPlayed.clear();
        session.releaseFilesPlayed.add(slot.filename);
      }
      return slot;
    } catch (err) {
      console.warn(`[Dead/Skipped] "${row.title}" (${err.message})`);
      statements.updateStatus.run('dead', row.id);
      return this.prepareSlotForSession(session, attempt + 1);
    }
  }

  async loadTorrentTrack(row, options = {}) {
    // Check if torrent is ALREADY loaded in any active session
    let existingTorrent = null;
    for (const s of this.userSessions.values()) {
      if (s.currentSlot?.dbId === row.id && s.currentSlot?.torrent && !s.currentSlot.torrent.destroyed) {
        existingTorrent = s.currentSlot.torrent;
        break;
      }
      if (s.nextSlot?.dbId === row.id && s.nextSlot?.torrent && !s.nextSlot.torrent.destroyed) {
        existingTorrent = s.nextSlot.torrent;
        break;
      }
    }

    if (existingTorrent) {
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

        const parsed = parseTrackFilename(picked.name, row.title);
        const slot = {
          id: ++this.slotCounter,
          dbId: row.id,
          title: row.title,
          releaseTitle: row.title,
          trackTitle: parsed.title,
          trackArtist: parsed.artist,
          genre: row.genre ?? null,
          year: row.year ?? null,
          year_start: row.year_start ?? row.year ?? null,
          year_end: row.year_end ?? row.year ?? null,
          torrent: existingTorrent,
          file: picked,
          filename: picked.name
        };
        this.allSlots.set(slot.id, slot);
        this.extractCover(slot).catch(() => {});
        return slot;
      }
    }

    const magnet = enhanceMagnet(row.magnet);
    const existing = await this.client.get(magnet);
    if (existing && !existing.destroyed) {
      if (!this.isTorrentInUse(existing)) {
        await new Promise((resolve) => existing.destroy({ destroyStore: true }, () => resolve()));
      }
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let selectedFile = null;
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
          torrent.destroy({ destroyStore: true }, () => {
            reject(new Error(reason));
          });
        }
      };

      // Watchdog 1: Wait for peers and metadata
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

        // Cache file list in SQLite
        try {
          const audioList = candidates.map((f) => ({ name: f.name, path: f.path, length: f.length }));
          statements.updateFileList.run(JSON.stringify(audioList), row.id);
        } catch {}

        selectedFile = pickTrackFromCandidates(candidates, options);
        if (!selectedFile) {
          settled = true;
          clearTimeout(metadataTimer);
          clearTimeout(dataTimer);
          resolve(null);
          return;
        }

        selectedFile.select();
        if (selectedFile._startPiece !== undefined && selectedFile._endPiece !== undefined) {
          const headerEnd = Math.min(selectedFile._startPiece + 2, selectedFile._endPiece);
          torrent.select(selectedFile._startPiece, headerEnd, 1);
        }

        const parsed = parseTrackFilename(selectedFile.name, row.title);
        const resultSlot = {
          id: ++this.slotCounter,
          dbId: row.id,
          title: row.title,
          releaseTitle: row.title,
          trackTitle: parsed.title,
          trackArtist: parsed.artist,
          genre: row.genre ?? null,
          year: row.year ?? null,
          year_start: row.year_start ?? row.year ?? null,
          year_end: row.year_end ?? row.year ?? null,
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

        // Watchdog 2: Wait for first file data chunk
        dataTimer = setTimeout(() => {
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
    for (const session of this.userSessions.values()) {
      if (session.currentSlot?.torrent === torrent || session.nextSlot?.torrent === torrent) {
        return true;
      }
    }
    return false;
  }

  destroySlot(slot, session = null) {
    if (!slot || !slot.torrent) return;
    if (session) {
      session.retiredSlots.set(slot.id, slot);
    }
    setTimeout(() => {
      if (session) {
        session.retiredSlots.delete(slot.id);
      }
      this.allSlots.delete(slot.id);
      if (slot.torrent && !slot.torrent.destroyed) {
        if (!this.isTorrentInUse(slot.torrent)) {
          slot.torrent.destroy({ destroyStore: true }, () => {});
        }
      }
    }, 20_000);
  }

  async inspectTorrentFiles(torrentId) {
    const row = statements.getTorrentById.get(torrentId);
    if (!row) throw new Error('Release not found');

    if (row.file_list) {
      try {
        return JSON.parse(row.file_list);
      } catch {}
    }

    // Check if torrent is active in any session
    for (const s of this.userSessions.values()) {
      if (s.currentSlot?.dbId === torrentId && s.currentSlot.torrent?.files) {
        const list = s.currentSlot.torrent.files
          .filter((f) => {
            const ext = path.extname(f.name).toLowerCase();
            return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
          })
          .map((f) => ({ name: f.name, path: f.path, length: f.length }));
        if (list.length > 0) {
          statements.updateFileList.run(JSON.stringify(list), torrentId);
          return list;
        }
      }
    }

    // Fetch metadata on demand with enhanced trackers
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        if (!torrent.destroyed) torrent.destroy({ destroyStore: true });
        reject(new Error('Timeout fetching release tracklist'));
      }, 12_000);

      const magnet = enhanceMagnet(row.magnet);
      const torrent = this.client.add(magnet, {
        store: MemoryChunkStore,
        deselect: true
      });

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
          torrent.destroy({ destroyStore: true });
        }

        if (audioFiles.length > 0) {
          statements.updateFileList.run(JSON.stringify(audioFiles), torrentId);
        }
        resolve(audioFiles);
      });

      torrent.on('error', (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }
}
