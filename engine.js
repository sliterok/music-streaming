import WebTorrent from 'webtorrent';
import MemoryChunkStore from 'memory-chunk-store';
import path from 'node:path';
import { statements } from './db.js';

const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.ogg', '.flac', '.opus', '.wav']);
const MAX_FILE_BYTES = 500 * 1024 * 1024; // 25 MB cap to skip full-album mixes
const METADATA_TIMEOUT_MS = 5_000;
const FIRST_FILE_DATA_TIMEOUT_MS = 40_000;

export class RadioEngine {
  constructor() {
    this.client = new WebTorrent();
    this.currentSlot = null;
    this.nextSlot = null;
    this.isPrefetching = false;
    this.currentFilter = {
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

  async skip(banCurrent = false) {
    if (this.currentSlot) {
      if (banCurrent) {
        statements.updateStatus.run('banned', this.currentSlot.dbId);
        console.log(`[Banned] ${this.currentSlot.title}`);
      }
      await this.#destroySlot(this.currentSlot);
      this.currentSlot = null;
    }

    if (this.nextSlot) {
      this.currentSlot = this.nextSlot;
      this.nextSlot = null;
      this.prefetchNext();
    } else {
      this.currentSlot = await this.#prepareSlot();
      this.prefetchNext();
    }

    return this.getStatus();
  }

  async setFilter({
    genres = null,
    genre = null,
    genreMode = 'OR',
    yearFrom = null,
    yearTo = null,
    year = null
  } = {}) {
    let targetGenres = [];
    if (Array.isArray(genres)) {
      targetGenres = genres;
    } else if (typeof genres === 'string' && genres.trim()) {
      targetGenres = genres.split(/[,/|;]/);
    } else if (genre && typeof genre === 'string') {
      targetGenres = [genre];
    }

    // Clean, trim, and deduplicate
    targetGenres = Array.from(
      new Set(
        targetGenres
          .map((g) => (typeof g === 'string' ? g.trim() : ''))
          .filter((g) => g.length > 0 && g.toLowerCase() !== 'all')
      )
    ).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    const targetMode = String(genreMode).toUpperCase() === 'AND' ? 'AND' : 'OR';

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

    const changed =
      targetMode !== this.currentFilter.genreMode ||
      targetYearFrom !== this.currentFilter.yearFrom ||
      targetYearTo !== this.currentFilter.yearTo ||
      targetGenres.length !== this.currentFilter.genres.length ||
      targetGenres.some((g, i) => g !== this.currentFilter.genres[i]);

    if (!changed) {
      return this.getStatus();
    }

    // Pre-check if at least 1 torrent matches the requested filter before applying
    const matching = statements.countMatching.get({
      genres: targetGenres,
      genreMode: targetMode,
      yearFrom: targetYearFrom,
      yearTo: targetYearTo
    });

    if (!matching || matching.count === 0) {
      const descParts = [];
      if (targetGenres.length > 0) {
        descParts.push(`genres=[${targetGenres.join(', ')}] (${targetMode})`);
      }
      if (targetYearFrom || targetYearTo) {
        descParts.push(`years=${targetYearFrom ?? 'any'}-${targetYearTo ?? 'any'}`);
      }
      throw new Error(`No active releases found matching filter (${descParts.join(', ') || 'none'}).`);
    }

    const previousFilter = {
      genres: [...this.currentFilter.genres],
      genreMode: this.currentFilter.genreMode,
      yearFrom: this.currentFilter.yearFrom,
      yearTo: this.currentFilter.yearTo
    };

    this.currentFilter = {
      genres: targetGenres,
      genreMode: targetMode,
      yearFrom: targetYearFrom,
      yearTo: targetYearTo
    };

    console.log(
      `[Engine] Filter changed: genres=[${this.currentFilter.genres.join(', ')}] (${this.currentFilter.genreMode}), years=${this.currentFilter.yearFrom ?? 'any'}-${this.currentFilter.yearTo ?? 'any'} (${matching.count} matches)`
    );

    // Invalidate prefetch slot since it was prepared under the old filter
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

  getStatus() {
    const slot = this.currentSlot;
    return {
      title: slot?.title ?? 'Loading...',
      filename: slot?.filename ?? '',
      genre: slot?.genre ?? null,
      year: slot?.year ?? null,
      peers: slot?.torrent?.numPeers ?? 0,
      downloadSpeed: slot?.torrent?.downloadSpeed ?? 0,
      progress: slot?.file ? Math.round(slot.file.progress * 100) : 0,
      nextTrackReady: Boolean(this.nextSlot),
      currentFilter: this.currentFilter
    };
  }

  async #prepareSlot(attempt = 1) {
    if (attempt > 500) {
      throw new Error('Exceeded max consecutive dead torrent retries.');
    }

    const currentId = this.currentSlot?.dbId ?? 0;
    const nextId = this.nextSlot?.dbId ?? 0;
    const row = statements.pickRandomActive.get({
      excludeId1: currentId,
      excludeId2: nextId,
      genres: this.currentFilter.genres,
      genreMode: this.currentFilter.genreMode,
      yearFrom: this.currentFilter.yearFrom,
      yearTo: this.currentFilter.yearTo
    });

    if (!row) {
      const descParts = [];
      if (this.currentFilter.genres.length > 0) {
        descParts.push(`genres=[${this.currentFilter.genres.join(', ')}] (${this.currentFilter.genreMode})`);
      }
      if (this.currentFilter.yearFrom || this.currentFilter.yearTo) {
        descParts.push(`years=${this.currentFilter.yearFrom ?? 'min'}..${this.currentFilter.yearTo ?? 'max'}`);
      }
      const filterDesc = descParts.join(', ') || 'none';
      throw new Error(`No active torrents found matching active filter (${filterDesc}).`);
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

  async #loadTorrentTrack(row) {
    // Safety guard: never reload or destroy torrent currently playing in currentSlot or nextSlot
    if (this.currentSlot?.dbId === row.id) {
      throw new Error(`Torrent ${row.id} is already in currentSlot`);
    }
    if (this.nextSlot?.dbId === row.id) {
      throw new Error(`Torrent ${row.id} is already in nextSlot`);
    }

    // Remove existing duplicate torrent instance in client if present (e.g. from a previous aborted attempt)
    const existing = await this.client.get(row.magnet);
    if (existing && !existing.destroyed) {
      if (this.currentSlot?.torrent === existing || this.nextSlot?.torrent === existing) {
        throw new Error(`Torrent instance for ${row.id} is actively playing/prefetched; cannot destroy`);
      }
      await new Promise((resolve) => existing.destroy({ destroyStore: true }, () => resolve()));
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

      // Watchdog 1: Wait for peers and metadata (ready event)
      metadataTimer = setTimeout(() => {
        failAndCleanup(`Timeout waiting for metadata (${METADATA_TIMEOUT_MS / 1000}s)`);
      }, METADATA_TIMEOUT_MS);

      torrent.on('error', (err) => failAndCleanup(err.message));

      torrent.once('ready', () => {
        if (settled) return;
        clearTimeout(metadataTimer);

        // Deselect all pieces explicitly before picking a single track
        if (torrent.pieces.length > 0) {
          torrent.deselect(0, torrent.pieces.length - 1, false);
        }

        const candidates = torrent.files.filter((f) => {
          const ext = path.extname(f.name).toLowerCase();
          return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
        });

        if (candidates.length === 0) {
          if (torrent.files) console.log(torrent.files.map(el => [el.path, el.length]));
          return failAndCleanup('No valid audio tracks under 25MB');
        }

        selectedFile = candidates[Math.floor(Math.random() * candidates.length)];
        selectedFile.select();

        // If already cached in memory (e.g., instant hit), resolve immediately
        if (selectedFile.downloaded > 0) {
          settled = true;
          resolve({
            dbId: row.id,
            title: row.title,
            genre: row.genre ?? null,
            year: row.year ?? null,
            torrent,
            file: selectedFile,
            filename: selectedFile.name
          });
          return;
        }

        // Watchdog 2: Wait for first file data chunk (download event)
        dataTimer = setTimeout(() => {
          failAndCleanup(`Timeout waiting for first file data (${FIRST_FILE_DATA_TIMEOUT_MS / 1000}s)`);
        }, FIRST_FILE_DATA_TIMEOUT_MS);

        const onDownload = (bytes) => {
          if (settled) return;
          settled = true;
          clearTimeout(dataTimer);
          torrent.removeListener('download', onDownload);
          resolve({
            dbId: row.id,
            title: row.title,
            genre: row.genre ?? null,
            year: row.year ?? null,
            torrent,
            file: selectedFile,
            filename: selectedFile.name
          });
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