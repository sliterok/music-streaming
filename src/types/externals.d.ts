declare module "webtorrent" {
	import type { Readable } from "node:stream";
	import type { EventEmitter } from "node:events";

	export interface TorrentFile {
		name: string;
		path: string;
		length: number;
		downloaded: number;
		progress: number;
		destroyed?: boolean;
		_startPiece?: number;
		_endPiece?: number;
		select(priority?: number): void;
		deselect(): void;
		createReadStream(opts?: { start?: number; end?: number }): Readable;
	}

	export interface TorrentWire extends EventEmitter {
		peerId?: string;
		remoteAddress?: string;
		type?: string;
		isSeeder?: boolean;
		amChoking: boolean;
		peerInterested: boolean;
		uploaded: number;
		downloaded: number;
		choke(): void;
		unchoke(): void;
		uploadSpeed(): number;
		downloadSpeed(): number;
	}

	export interface Torrent extends EventEmitter {
		infoHash: string;
		magnetURI: string;
		name: string;
		ready: boolean;
		length: number;
		pieceLength: number;
		files: TorrentFile[];
		pieces: Array<unknown>;
		wires: TorrentWire[];
		numPeers: number;
		downloadSpeed: number;
		uploadSpeed: number;
		/** Bytes of verified plus in-progress pieces held by the store. */
		downloaded: number;
		/** Bytes received from the swarm this session, including discarded data. */
		received: number;
		uploaded: number;
		progress: number;
		destroyed: boolean;
		/** Internal: number of upload slots used by the choking algorithm. */
		_rechokeNumSlots?: number;
		select(start: number, end: number, priority?: number | false, notify?: () => void): void;
		deselect(start: number, end: number, priority?: number | false): void;
		destroy(opts?: { destroyStore?: boolean }, cb?: (err?: Error | null) => void): void;
		on(event: "wire", listener: (wire: TorrentWire) => void): this;
		on(event: "error", listener: (err: Error) => void): this;
		on(event: "download" | "upload", listener: (bytes: number) => void): this;
		on(event: string, listener: (...args: any[]) => void): this;
		once(event: "ready", listener: () => void): this;
		once(event: string, listener: (...args: any[]) => void): this;
	}

	export interface WebTorrentOptions {
		torrentPort?: number;
		dhtPort?: number;
		dht?: boolean | Record<string, unknown>;
		tracker?: boolean | Record<string, unknown>;
		webSeeds?: boolean;
		utp?: boolean;
		downloadLimit?: number;
		uploadLimit?: number;
		maxConns?: number;
	}

	export interface TorrentAddOptions {
		store?: unknown;
		deselect?: boolean;
		path?: string;
		announce?: string[];
		/** Upload slots for the choking algorithm; 0 disables uploads. */
		uploads?: number | false;
	}

	export default class WebTorrent extends EventEmitter {
		torrents: Torrent[];
		downloadSpeed: number;
		uploadSpeed: number;
		torrentPort: number;
		dhtPort: number;
		constructor(opts?: WebTorrentOptions);
		add(
			torrentId: string | Buffer,
			opts?: TorrentAddOptions,
			onTorrent?: (torrent: Torrent) => void,
		): Torrent;
		get(torrentId: string | Buffer): Promise<Torrent | null> | Torrent | null;
		seed(
			input: string | string[] | Buffer | Buffer[],
			opts?: { announce?: string[]; name?: string; private?: boolean; store?: unknown },
			onSeed?: (torrent: Torrent) => void,
		): Torrent;
		throttleDownload(rate: number): void;
		throttleUpload(rate: number): void;
		destroy(cb?: (err?: Error | null) => void): void;
	}
}

declare module "memory-chunk-store" {
	export default class MemoryChunkStore {
		constructor(chunkLength: number, opts?: Record<string, unknown>);
	}
}
