import WebTorrent from 'webtorrent';
import MemoryChunkStore from 'memory-chunk-store';
import path from 'node:path';
import { statements } from './db.js';

const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.ogg', '.flac', '.opus', '.wav']);
const MAX_FILE_BYTES = 500 * 1024 * 1024; // 25 MB cap to skip full-album mixes
const DEAD_TIMEOUT_MS = 6_000;

export class RadioEngine {
  constructor() {
    this.client = new WebTorrent();
    this.currentSlot = null;
    this.nextSlot = null;
    this.isPrefetching = false;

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

  getStatus() {
    const slot = this.currentSlot;
    return {
      title: slot?.title ?? 'Loading...',
      filename: slot?.filename ?? '',
      peers: slot?.torrent?.numPeers ?? 0,
      downloadSpeed: slot?.torrent?.downloadSpeed ?? 0,
      progress: slot?.file ? Math.round(slot.file.progress * 100) : 0,
      nextTrackReady: Boolean(this.nextSlot)
    };
  }

  async #prepareSlot(attempt = 1) {
    if (attempt > 500) {
      throw new Error('Exceeded max consecutive dead torrent retries.');
    }

    const row = statements.pickRandomActive.get();
    if (!row) {
      throw new Error('No active torrents remaining in database.');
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
    // Remove existing duplicate torrent instance in client if present
    const existing = await this.client.get(row.magnet);
    if (existing && !existing.destroyed) {
      await new Promise((resolve) => existing.destroy({ destroyStore: true }, () => resolve()));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let selectedFile = null;

      const torrent = this.client.add(row.magnet, {
        store: MemoryChunkStore,
        deselect: true
      });

      const failAndCleanup = (reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        if (torrent.destroyed) {
          reject(new Error(reason));
        } else {
          torrent.destroy({ destroyStore: true }, () => {
            reject(new Error(reason));
          });
        }
      };

      // Must emit 'ready' AND receive first piece bytes within 20s
      const watchdog = setTimeout(() => {
        failAndCleanup('Timeout waiting for peers/first piece (20s)');
      }, DEAD_TIMEOUT_MS);

      torrent.on('error', (err) => failAndCleanup(err.message));

      torrent.once('ready', () => {
        // Deselect all pieces explicitly before picking a single track
        if (torrent.pieces.length > 0) {
          torrent.deselect(0, torrent.pieces.length - 1, false);
        }

        const candidates = torrent.files.filter((f) => {
          const ext = path.extname(f.name).toLowerCase();
          return AUDIO_EXTS.has(ext) && f.length > 0 && f.length <= MAX_FILE_BYTES;
        });

        if (candidates.length === 0) {
          if(torrent.files) console.log(torrent.files.map(el => [el.path, el.length]))
          return failAndCleanup('No valid audio tracks under 25MB');
        }

        selectedFile = candidates[Math.floor(Math.random() * candidates.length)];
        selectedFile.select();

        // If already cached in memory (e.g., instant hit), resolve immediately
        if (selectedFile.downloaded > 0) {
          settled = true;
          clearTimeout(watchdog);
          resolve({
            dbId: row.id,
            title: row.title,
            torrent,
            file: selectedFile,
            filename: selectedFile.name
          });
        }
      });

      torrent.once('download', () => {
        if (settled || !selectedFile) return;
        settled = true;
        clearTimeout(watchdog);
        resolve({
          dbId: row.id,
          title: row.title,
          torrent,
          file: selectedFile,
          filename: selectedFile.name
        });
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