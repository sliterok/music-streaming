import WebTorrent from 'webtorrent';
import MemoryChunkStore from 'memory-chunk-store';
import path from 'node:path';
import { statements, normalizeGenreQuery } from './db.js';

const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.ogg', '.flac', '.opus', '.wav']);
const MAX_FILE_BYTES = 500 * 1024 * 1024; // 500 MB cap
const METADATA_TIMEOUT_MS = 6_000;
const FIRST_FILE_DATA_TIMEOUT_MS = 45_000;

export class RadioEngine {
  constructor() {
    this.client = new WebTorrent();
    this.currentSlot = null;
    this.nextSlot = null;
    this.isPrefetching = false;
    this.pinnedReleaseId = null;
    this.pinnedFilesPlayed = new Set();
    this.currentHistoryId = null;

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
      throw new Error('No active torrents in SQLite. Run "npm run import" first.');
    }
    console.log(`[Engine] Initializing first track from ${count} active torrents...`);
    this.currentSlot = await this.#prepareSlot();
    this.#recordHistory(this.currentSlot);
    this.prefetchNext();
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
      await this.#destroySlot(this.currentSlot);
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
      await this.#destroySlot(this.nextSlot);
      this.nextSlot = null;
    }

    // If current slot is different or destroyed, destroy it
    if (this.currentSlot) {
      await this.#destroySlot(this.currentSlot);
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

    // Pre-check if at least 1 torrent matches the requested filter before applying
    const matching = statements.countMatching.get({
      genreConstructor: query,
      yearFrom: targetYearFrom,
      yearTo: targetYearTo
    });

    if (!matching || matching.count === 0) {
      throw new Error('No active releases found matching filter query.');
    }

    // Extract flat genres list for status/backward compatibility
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
      `[Engine] Filter changed: ${query.groups.length} genre groups, years=${targetYearFrom ?? 'any'}-${targetYearTo ?? 'any'} (${matching.count} matches)`
    );

    // If pinned, unpin on explicit global filter change so user experiences the filter
    if (this.pinnedReleaseId) {
      this.pinnedReleaseId = null;
      this.pinnedFilesPlayed.clear();
    }

    // Invalidate prefetch slot
    if (this.nextSlot) {
      await this.#destroySlot(this.nextSlot);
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

    // Fetch metadata on demand
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        if (!torrent.destroyed) torrent.destroy({ destroyStore: true });
        reject(new Error('Timeout fetching release tracklist'));
      }, 12_000);

      const torrent = this.client.add(row.magnet, {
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

        // Destroy temporary torrent instance unless actively playing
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

  getStatus() {
    const slot = this.currentSlot;
    const isReleaseFav = slot?.dbId
      ? Boolean(statements.getTorrentById.get(slot.dbId)?.is_favorite)
      : false;
    const isTrackFav =
      slot?.title && slot?.filename
        ? statements.isTrackFavorite(slot.title, slot.filename)
        : false;

    return {
      dbId: slot?.dbId ?? null,
      title: slot?.title ?? 'Loading...',
      filename: slot?.filename ?? '',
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
    if (attempt > 500) {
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
          // If all tracks played, reset and try once more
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
    // If this torrent is ALREADY loaded in currentSlot or nextSlot and we just want another file from it:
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
        return {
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

    // Remove existing duplicate torrent instance in client if present and not currently active
    const existing = await this.client.get(row.magnet);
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

      const torrent = this.client.add(row.magnet, {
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

        const resultSlot = {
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
    return new Promise((resolve) => {
      if (!slot?.torrent || slot.torrent.destroyed) return resolve();
      slot.torrent.destroy({ destroyStore: true }, () => resolve());
    });
  }
}
