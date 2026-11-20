import WebTorrent from 'webtorrent';
import MemoryChunkStore from 'memory-chunk-store';
import path from 'node:path';
import { statements, normalizeGenreQuery } from './db.js';

const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.ogg', '.flac', '.opus', '.wav']);
const MAX_FILE_BYTES = 500 * 1024 * 1024; // 500 MB cap
const METADATA_TIMEOUT_MS = 12_000;
const FIRST_FILE_DATA_TIMEOUT_MS = 20_000;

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

export class RadioEngine {
  constructor() {
    this.client = new WebTorrent({
      torrentPort: 0,
      dhtPort: 0,
      dht: true
    });
    this.currentSlot = null;
    this.nextSlot = null;
    this.isPrefetching = false;
    this.isInitializing = true;
    this.pinnedReleaseId = null;
    this.pinnedFilesPlayed = new Set();
    this.currentHistoryId = null;
    this.slotCounter = 0;
    this.retiredSlots = new Map();

    this.currentFilter = {
      genreConstructor: { conjunction: 'AND', groups: [] },
      genres: [],
      genreMode: 'OR',
      yearFrom: null,
      yearTo: null
    };

    this.client.on('error', (err) => {
      console.error('[WebTorrent Client Error]', err.message);
    });
  }

  async init() {
    const { count } = statements.countActive.get();
    if (count === 0) {
      this.isInitializing = false;
      throw new Error('No active torrents in SQLite. Run "npm run import" first.');
    }
    console.log(`[Engine] Initializing first track from ${count} active torrents...`);
    try {
      this.currentSlot = await this.#prepareSlot();
      this.#recordHistory(this.currentSlot);
      this.prefetchNext();
    } finally {
      this.isInitializing = false;
    }
  }

  prefetchNext() {
    if (this.isPrefetching || this.nextSlot) return;
    this.isPrefetching = true;

    this.#prepareSlot()
      .then((slot) => {
        this.nextSlot = slot;
        console.log(`[Prefetch Ready] ${slot.title} -> ${slot.filename}`);
      })
      .catch((err) => {
        console.error('[Prefetch Failed]', err.message);
      })
      .finally(() => {
        this.isPrefetching = false;
      });
  }

  #recordHistory(slot) {
    if (!slot) return;
    try {
      const info = statements.addPlayHistory.run({
        torrent_id: slot.dbId,
        title: slot.title,
        filename: slot.filename,
        genre: slot.genre ?? null,
        year_start: slot.year_start ?? slot.year ?? null,
        year_end: slot.year_end ?? slot.year ?? null,
        played_at: Date.now()
      });
      this.currentHistoryId = info.lastInsertRowid;
    } catch (err) {
      console.error('[History Record Error]', err.message);
    }
  }

  getSlotForStream(slotId = null) {
    if (slotId) {
      const idNum = parseInt(slotId, 10);
      if (this.currentSlot?.id === idNum) return this.currentSlot;
      if (this.nextSlot?.id === idNum) return this.nextSlot;
      if (this.retiredSlots.has(idNum)) return this.retiredSlots.get(idNum);
    }
    return this.currentSlot;
  }

  async skip(banCurrent = false) {
    if (this.currentSlot) {
      if (banCurrent) {
        statements.updateStatus.run('banned', this.currentSlot.dbId);
        console.log(`[Banned] ${this.currentSlot.title}`);
        if (this.pinnedReleaseId === this.currentSlot.dbId) {
          this.pinnedReleaseId = null;
          this.pinnedFilesPlayed.clear();
        }
      }
      this.#destroySlot(this.currentSlot);
      this.currentSlot = null;
    }

    if (this.nextSlot) {
      this.currentSlot = this.nextSlot;
      this.nextSlot = null;
      this.#recordHistory(this.currentSlot);
      this.prefetchNext();
    } else {
      this.currentSlot = await this.#prepareSlot();
      this.#recordHistory(this.currentSlot);
      this.prefetchNext();
    }

    return this.getStatus();
  }

  async prev() {
    const prevItem = statements.getPreviousHistory(this.currentHistoryId);
    if (!prevItem) {
      throw new Error('No previous track in history.');
    }

    return await this.playSpecificTrack({
      torrentId: prevItem.torrent_id,
      filename: prevItem.filename,
      isPrev: true,
      historyId: prevItem.id
    });
  }

  async playSpecificTrack({
    torrentId,
    filename = null,
    pin = false,
    isPrev = false,
    historyId = null
  } = {}) {
    const row = statements.getTorrentById.get(torrentId);
    if (!row) {
      throw new Error(`Torrent with ID ${torrentId} not found.`);
    }

    if (pin) {
      this.pinnedReleaseId = torrentId;
      this.pinnedFilesPlayed.clear();
    }

    // Invalidate prefetch
    if (this.nextSlot) {
      this.#destroySlot(this.nextSlot);
      this.nextSlot = null;
    }

    if (this.currentSlot) {
      this.#destroySlot(this.currentSlot);
      this.currentSlot = null;
    }

    this.currentSlot = await this.#loadTorrentTrack(row, { preferredFilename: filename });

    if (this.pinnedReleaseId === torrentId) {
      this.pinnedFilesPlayed.add(this.currentSlot.filename);
    }

    if (isPrev && historyId) {
      this.currentHistoryId = historyId;
    } else {
      this.#recordHistory(this.currentSlot);
    }

    this.prefetchNext();
    return this.getStatus();
  }

  togglePinRelease(targetTorrentId = null) {
    const idToPin = targetTorrentId || this.currentSlot?.dbId;
    if (!idToPin) {
      throw new Error('No release currently playing to pin.');
    }

    if (this.pinnedReleaseId === idToPin) {
      // Unpin
      this.pinnedReleaseId = null;
      this.pinnedFilesPlayed.clear();
      console.log(`[Unpinned] Release ${idToPin}`);
    } else {
      this.pinnedReleaseId = idToPin;
      this.pinnedFilesPlayed.clear();
      if (this.currentSlot?.dbId === idToPin && this.currentSlot?.filename) {
        this.pinnedFilesPlayed.add(this.currentSlot.filename);
      }
      console.log(`[Pinned] Release ${idToPin}`);
    }

    // Invalidate next prefetch slot so it will prepare from the pinned release
    if (this.nextSlot) {
      this.#destroySlot(this.nextSlot);
      this.nextSlot = null;
      this.prefetchNext();
    }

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

    console.log(
      `[Engine] Filter changed: ${query.groups.length} groups, years=${targetYearFrom ?? 'any'}-${targetYearTo ?? 'any'} (${matching.count} matches)`
    );

    if (this.pinnedReleaseId) {
      this.pinnedReleaseId = null;
      this.pinnedFilesPlayed.clear();
    }

    if (this.nextSlot) {
      this.#destroySlot(this.nextSlot);
      this.nextSlot = null;
    }

    try {
      return await this.skip(false);
    } catch (err) {
      console.error('[Engine] Failed to apply new filter, rolling back:', err.message);
      this.currentFilter = previousFilter;
      throw err;
    }
  }

  getCurrentReleaseFiles() {
    if (!this.currentSlot?.dbId) return [];
    if (this.currentSlot?.torrent?.files) {
      return this.currentSlot.torrent.files
        .filter((f) => {
          const ext = path.extname(f.name).toLowerCase();
          return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
        })
        .map((f) => ({
          name: f.name,
          path: f.path,
          length: f.length,
          isPlaying: f.name === this.currentSlot.filename
        }));
    }
    const row = statements.getTorrentById.get(this.currentSlot.dbId);
    if (row?.file_list) {
      try {
        return JSON.parse(row.file_list).map((f) => ({
          ...f,
          isPlaying: f.name === this.currentSlot.filename
        }));
      } catch {}
    }
    return [];
  }

  async inspectTorrentFiles(torrentId) {
    const row = statements.getTorrentById.get(torrentId);
    if (!row) throw new Error('Release not found');

    if (row.file_list) {
      try {
        return JSON.parse(row.file_list);
      } catch {}
    }

    if (this.currentSlot?.dbId === torrentId && this.currentSlot.torrent?.files) {
      const list = this.currentSlot.torrent.files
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

        if (this.currentSlot?.torrent !== torrent && this.nextSlot?.torrent !== torrent) {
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

  getStatus(userId = 1) {
    const slot = this.currentSlot;
    const isReleaseFav = slot?.dbId
      ? statements.isReleaseFavorite(slot.dbId, userId)
      : false;
    const isTrackFav =
      slot?.title && slot?.filename
        ? statements.isTrackFavorite(slot.title, slot.filename, userId)
        : false;
    const magnet = slot?.dbId ? (statements.getTorrentById.get(slot.dbId)?.magnet || null) : null;

    return {
      slotId: slot?.id ?? null,
      dbId: slot?.dbId ?? null,
      title: slot?.title ?? (this.isInitializing ? 'Connecting to BitTorrent swarm...' : 'Idle'),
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
      isPinned: Boolean(this.pinnedReleaseId),
      pinnedReleaseId: this.pinnedReleaseId,
      isReleaseFavorite: isReleaseFav,
      isTrackFavorite: isTrackFav,
      currentFilter: this.currentFilter,
      currentHistoryId: this.currentHistoryId
    };
  }

  async #prepareSlot(attempt = 1) {
    if (attempt > 30) {
      throw new Error('Exceeded max consecutive dead torrent retries.');
    }

    // 1. PINNED RELEASE LOGIC
    if (this.pinnedReleaseId) {
      const row = statements.getTorrentById.get(this.pinnedReleaseId);
      if (!row || row.status !== 'active') {
        console.warn(`[Engine] Pinned release ${this.pinnedReleaseId} inactive, unpinning.`);
        this.pinnedReleaseId = null;
        this.pinnedFilesPlayed.clear();
      } else {
        try {
          return await this.#loadTorrentTrack(row, { avoidFiles: this.pinnedFilesPlayed });
        } catch (err) {
          console.warn(`[Pinned Track Skip] ${err.message}`);
          this.pinnedFilesPlayed.clear();
          return await this.#loadTorrentTrack(row, {});
        }
      }
    }

    // 2. RANDOM ACTIVE SELECTION UNDER FILTER
    const currentId = this.currentSlot?.dbId ?? 0;
    const nextId = this.nextSlot?.dbId ?? 0;
    const row = statements.pickRandomActive.get({
      excludeId1: currentId,
      excludeId2: nextId,
      genreConstructor: this.currentFilter.genreConstructor,
      yearFrom: this.currentFilter.yearFrom,
      yearTo: this.currentFilter.yearTo
    });

    if (!row) {
      throw new Error('No active torrents found matching active filter.');
    }

    statements.markPlayed.run(Date.now(), row.id);

    try {
      return await this.#loadTorrentTrack(row);
    } catch (err) {
      console.warn(`[Dead/Skipped] "${row.title}" (${err.message})`);
      statements.updateStatus.run('dead', row.id);
      return this.#prepareSlot(attempt + 1);
    }
  }

  async #loadTorrentTrack(row, options = {}) {
    // If this torrent is ALREADY loaded in currentSlot or nextSlot and we want another file from it:
    const activeSlot =
      (this.currentSlot?.dbId === row.id && this.currentSlot) ||
      (this.nextSlot?.dbId === row.id && this.nextSlot);

    if (activeSlot && activeSlot.torrent && !activeSlot.torrent.destroyed) {
      const t = activeSlot.torrent;
      const candidates = t.files.filter((f) => {
        const ext = path.extname(f.name).toLowerCase();
        return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
      });

      if (candidates.length > 0) {
        let picked = null;
        if (options.preferredFilename) {
          picked = candidates.find((f) => f.name === options.preferredFilename || f.path === options.preferredFilename);
        }
        if (!picked && options.avoidFiles && options.avoidFiles.size > 0) {
          const unplayed = candidates.filter((f) => !options.avoidFiles.has(f.name) && !options.avoidFiles.has(f.path));
          if (unplayed.length > 0) {
            picked = unplayed[Math.floor(Math.random() * unplayed.length)];
          }
        }
        if (!picked) {
          picked = candidates[Math.floor(Math.random() * candidates.length)];
        }

        picked.select();
        if (picked._startPiece !== undefined && picked._endPiece !== undefined) {
          const headerEnd = Math.min(picked._startPiece + 2, picked._endPiece);
          t.select(picked._startPiece, headerEnd, 1);
        }

        return {
          id: ++this.slotCounter,
          dbId: row.id,
          title: row.title,
          genre: row.genre ?? null,
          year: row.year ?? null,
          year_start: row.year_start ?? row.year ?? null,
          year_end: row.year_end ?? row.year ?? null,
          torrent: t,
          file: picked,
          filename: picked.name
        };
      }
    }

    const magnet = enhanceMagnet(row.magnet);
    const existing = await this.client.get(magnet);
    if (existing && !existing.destroyed) {
      if (this.currentSlot?.torrent !== existing && this.nextSlot?.torrent !== existing) {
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

        // Pick preferred or avoid already played
        if (options.preferredFilename) {
          selectedFile = candidates.find(
            (f) => f.name === options.preferredFilename || f.path === options.preferredFilename
          );
        }

        if (!selectedFile && options.avoidFiles && options.avoidFiles.size > 0) {
          const unplayed = candidates.filter(
            (f) => !options.avoidFiles.has(f.name) && !options.avoidFiles.has(f.path)
          );
          if (unplayed.length > 0) {
            selectedFile = unplayed[Math.floor(Math.random() * unplayed.length)];
          }
        }

        if (!selectedFile) {
          selectedFile = candidates[Math.floor(Math.random() * candidates.length)];
        }

        selectedFile.select();
        if (selectedFile._startPiece !== undefined && selectedFile._endPiece !== undefined) {
          const headerEnd = Math.min(selectedFile._startPiece + 2, selectedFile._endPiece);
          torrent.select(selectedFile._startPiece, headerEnd, 1);
        }

        const resultSlot = {
          id: ++this.slotCounter,
          dbId: row.id,
          title: row.title,
          genre: row.genre ?? null,
          year: row.year ?? null,
          year_start: row.year_start ?? row.year ?? null,
          year_end: row.year_end ?? row.year ?? null,
          torrent,
          file: selectedFile,
          filename: selectedFile.name
        };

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

  #destroySlot(slot) {
    if (!slot || !slot.torrent) return;
    if (this.currentSlot?.torrent === slot.torrent || this.nextSlot?.torrent === slot.torrent) {
      return;
    }
    // Defer destruction by 15s to allow existing stream/range requests to finish gracefully
    this.retiredSlots.set(slot.id, slot);
    setTimeout(() => {
      this.retiredSlots.delete(slot.id);
      if (slot.torrent && !slot.torrent.destroyed) {
        if (this.currentSlot?.torrent !== slot.torrent && this.nextSlot?.torrent !== slot.torrent) {
          slot.torrent.destroy({ destroyStore: true }, () => {});
        }
      }
    }, 15_000);
  }
}
