import type {
	FavoriteItem,
	GenreConstructorQuery,
	GenreGroup,
	HistoryItem,
	LoopMode,
	ReleaseItem,
	ShuffleMode,
	UserProfile,
	UserSettingsRow,
} from "../shared/types.ts";
import { normalizeGenreList } from "./genres.ts";

export interface SqlStatement<TRow = any> {
	get(...params: any[]): TRow | undefined;
	all(...params: any[]): TRow[];
	run(...params: any[]): { changes: number; lastInsertRowid: number | bigint };
}

export interface SqlDatabase {
	exec(sql: string): void;
	prepare<TRow = any>(sql: string): SqlStatement<TRow>;
	pragma(expr: string): any;
	transaction<TArgs extends any[], TRet>(fn: (...args: TArgs) => TRet): (...args: TArgs) => TRet;
}

const isBun = typeof Bun !== "undefined";
let db: SqlDatabase;

if (isBun) {
	const { Database: BunDatabase } = await import("bun:sqlite");
	// strict: bind `@name` parameters from plain object keys, matching better-sqlite3.
	const bunDb = new BunDatabase(process.env.RADIO_DB_PATH || "radio.db", { strict: true });
	const adapter: SqlDatabase = {
		exec: (sql: string) => bunDb.exec(sql),
		prepare: <TRow = any>(sql: string) => bunDb.prepare(sql) as unknown as SqlStatement<TRow>,
		pragma: (expr: string) => {
			const trimmed = String(expr).trim();
			if (trimmed.includes("=")) {
				bunDb.exec(`PRAGMA ${trimmed}`);
				return undefined;
			}
			return bunDb.prepare(`PRAGMA ${trimmed}`).all();
		},
		transaction: <TArgs extends any[], TRet>(fn: (...args: TArgs) => TRet) =>
			bunDb.transaction(fn) as (...args: TArgs) => TRet,
	};
	db = adapter;
} else {
	const { default: BetterSqlite3 } = await import("better-sqlite3");
	db = new BetterSqlite3(process.env.RADIO_DB_PATH || "radio.db") as unknown as SqlDatabase;
}

db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS torrents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    magnet TEXT UNIQUE NOT NULL,
    genre TEXT,
    year INTEGER,
    year_start INTEGER,
    year_end INTEGER,
    is_favorite INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active',
    last_played INTEGER DEFAULT 0,
    file_list TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_status_played ON torrents(status, last_played);
  CREATE INDEX IF NOT EXISTS idx_status_genre ON torrents(status, genre);
  CREATE INDEX IF NOT EXISTS idx_status_year ON torrents(status, year);

  CREATE TABLE IF NOT EXISTS play_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER DEFAULT 1,
    torrent_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    genre TEXT,
    year_start INTEGER,
    year_end INTEGER,
    played_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_history_played ON play_history(played_at DESC);

  CREATE TABLE IF NOT EXISTS favorites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER DEFAULT 1,
    type TEXT NOT NULL,
    torrent_id INTEGER,
    title TEXT NOT NULL,
    filename TEXT,
    genre TEXT,
    year_start INTEGER,
    year_end INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_fav_type ON favorites(user_id, type, torrent_id);

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    display_name TEXT,
    oauth_provider TEXT DEFAULT 'local',
    oauth_id TEXT,
    avatar_url TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_settings (
    user_id INTEGER PRIMARY KEY,
    pinned_release_id INTEGER,
    filter_json TEXT,
    player_source TEXT DEFAULT 'browser',
    volume REAL DEFAULT 0.9,
    playback_position REAL DEFAULT 0,
    playback_duration REAL DEFAULT 0,
    playback_state TEXT DEFAULT 'paused',
    shuffle INTEGER DEFAULT 0,
    shuffle_mode TEXT DEFAULT 'radio',
    loop_mode TEXT DEFAULT 'off',
    active_device_id TEXT,
    last_torrent_id INTEGER,
    last_filename TEXT,
    updated_at INTEGER NOT NULL
  );
`);

db.exec(`
  INSERT OR IGNORE INTO users (id, email, display_name, oauth_provider, created_at)
  VALUES (1, 'default@listener.local', 'Radio Listener', 'local', 1700000000000);
`);

const columns = (db.pragma("table_info(torrents)") as Array<{ name: string }>).map((c) => c.name);
if (!columns.includes("genre")) db.exec("ALTER TABLE torrents ADD COLUMN genre TEXT");
if (!columns.includes("year")) db.exec("ALTER TABLE torrents ADD COLUMN year INTEGER");
if (!columns.includes("year_start")) {
	db.exec("ALTER TABLE torrents ADD COLUMN year_start INTEGER");
	db.exec("UPDATE torrents SET year_start = year WHERE year_start IS NULL AND year IS NOT NULL");
}
if (!columns.includes("year_end")) {
	db.exec("ALTER TABLE torrents ADD COLUMN year_end INTEGER");
	db.exec("UPDATE torrents SET year_end = year WHERE year_end IS NULL AND year IS NOT NULL");
}
if (!columns.includes("is_favorite")) {
	db.exec("ALTER TABLE torrents ADD COLUMN is_favorite INTEGER DEFAULT 0");
}
if (!columns.includes("file_list")) {
	db.exec("ALTER TABLE torrents ADD COLUMN file_list TEXT");
}

const favCols = (db.pragma("table_info(favorites)") as Array<{ name: string }>).map((c) => c.name);
if (!favCols.includes("user_id")) {
	db.exec("ALTER TABLE favorites ADD COLUMN user_id INTEGER DEFAULT 1");
}

const histCols = (db.pragma("table_info(play_history)") as Array<{ name: string }>).map(
	(c) => c.name,
);
if (!histCols.includes("user_id")) {
	db.exec("ALTER TABLE play_history ADD COLUMN user_id INTEGER DEFAULT 1");
}

const userSettingsCols = (
	db.pragma("table_info(user_settings)") as Array<{ name: string }>
).map((c) => c.name);
if (!userSettingsCols.includes("volume")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN volume REAL DEFAULT 0.9");
}
if (!userSettingsCols.includes("playback_position")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN playback_position REAL DEFAULT 0");
}
if (!userSettingsCols.includes("playback_duration")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN playback_duration REAL DEFAULT 0");
}
if (!userSettingsCols.includes("playback_state")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN playback_state TEXT DEFAULT 'paused'");
}
if (!userSettingsCols.includes("shuffle")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN shuffle INTEGER DEFAULT 0");
}
if (!userSettingsCols.includes("shuffle_mode")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN shuffle_mode TEXT DEFAULT 'radio'");
}
if (!userSettingsCols.includes("active_device_id")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN active_device_id TEXT");
}
if (!userSettingsCols.includes("loop_mode")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN loop_mode TEXT DEFAULT 'off'");
}
if (!userSettingsCols.includes("last_torrent_id")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN last_torrent_id INTEGER");
}
if (!userSettingsCols.includes("last_filename")) {
	db.exec("ALTER TABLE user_settings ADD COLUMN last_filename TEXT");
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_status_year_start ON torrents(status, year_start);
  CREATE INDEX IF NOT EXISTS idx_status_year_end ON torrents(status, year_end);
`);

const rawGenresStmt = db.prepare<{ genre: string | null }>(`
  SELECT DISTINCT genre FROM torrents
  WHERE status = 'active' AND genre IS NOT NULL AND TRIM(genre) != ''
`);

const distinctYearsStmt = db.prepare<{ year: number }>(`
  SELECT DISTINCT year_start AS year FROM torrents WHERE status = 'active' AND year_start IS NOT NULL AND year_start > 0
  UNION
  SELECT DISTINCT year_end AS year FROM torrents WHERE status = 'active' AND year_end IS NOT NULL AND year_end > 0
  ORDER BY year ASC
`);

const pickStmtCache = new Map<string, SqlStatement<ReleaseItem>>();
const countStmtCache = new Map<string, SqlStatement<{ count: number }>>();

export interface FilterInput {
	excludeId1?: number;
	excludeId2?: number;
	excludeIds?: number[];
	limit?: number;
	genreConstructor?: GenreConstructorQuery | null;
	genres?: string[] | string | null;
	genre?: string | null;
	genreMode?: string | null;
	yearFrom?: number | string | null;
	yearTo?: number | string | null;
	year?: number | string | null;
	conjunction?: string;
	groups?: Array<{ operator?: string; genres?: string[] | string }>;
}

export function normalizeGenreQuery(input: unknown): GenreConstructorQuery {
	if (!input) {
		return { conjunction: "AND", groups: [] };
	}

	if (
		typeof input === "object" &&
		input !== null &&
		Array.isArray((input as { groups?: unknown }).groups)
	) {
		const obj = input as {
			conjunction?: unknown;
			groups: Array<{ operator?: unknown; genres?: unknown } | null>;
		};
		const conjunction: "AND" | "OR" =
			String(obj.conjunction).toUpperCase() === "OR" ? "OR" : "AND";
		const groups: GenreGroup[] = [];

		for (const grp of obj.groups) {
			if (!grp) continue;
			const operator: "AND" | "OR" =
				String(grp.operator).toUpperCase() === "AND" ? "AND" : "OR";
			const rawList = Array.isArray(grp.genres)
				? grp.genres
				: typeof grp.genres === "string"
					? grp.genres.split(/[,/|;]/)
					: [];

			const cleanGenres = Array.from(
				new Set(
					rawList
						.map((g) => (typeof g === "string" ? g.trim() : ""))
						.filter((g) => g.length > 0 && g.toLowerCase() !== "all"),
				),
			).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

			if (cleanGenres.length > 0) {
				groups.push({ operator, genres: cleanGenres });
			}
		}

		return { conjunction, groups };
	}

	let rawList: unknown[] = [];
	if (typeof input === "string" && input.trim()) {
		rawList = input.split(/[,/|;]/);
	} else if (typeof input === "object" && input !== null) {
		const obj = input as { genres?: unknown; genre?: unknown; genreMode?: unknown };
		if (Array.isArray(obj.genres)) {
			rawList = obj.genres;
		} else if (typeof obj.genres === "string" && obj.genres.trim()) {
			rawList = obj.genres.split(/[,/|;]/);
		} else if (typeof obj.genre === "string" && obj.genre.trim()) {
			rawList = [obj.genre];
		}
	}

	const cleanGenres = Array.from(
		new Set(
			rawList
				.map((g) => (typeof g === "string" ? g.trim() : ""))
				.filter((g) => g.length > 0 && g.toLowerCase() !== "all"),
		),
	).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

	if (cleanGenres.length === 0) {
		return { conjunction: "AND", groups: [] };
	}

	const rawMode =
		typeof input === "object" && input !== null
			? (input as { genreMode?: unknown }).genreMode
			: "OR";
	const operator: "AND" | "OR" = String(rawMode).toUpperCase() === "AND" ? "AND" : "OR";
	return {
		conjunction: "AND",
		groups: [{ operator, genres: cleanGenres }],
	};
}

function buildGenreSQLClause(query: GenreConstructorQuery | null): string {
	if (!query || !query.groups || query.groups.length === 0) {
		return "";
	}

	const groupClauses: string[] = [];
	for (let i = 0; i < query.groups.length; i++) {
		const grp = query.groups[i]!;
		const conditions: string[] = [];

		for (let j = 0; j < grp.genres.length; j++) {
			conditions.push(
				`instr(',' || replace(lower(genre), ', ', ',') || ',', ',' || lower(@g_${i}_${j}) || ',') > 0`,
			);
		}

		if (conditions.length > 0) {
			groupClauses.push(`(${conditions.join(` ${grp.operator} `)})`);
		}
	}

	if (groupClauses.length === 0) return "";
	return `AND (${groupClauses.join(` ${query.conjunction} `)})`;
}

function getGenreCacheKey(query: GenreConstructorQuery | null): string {
	if (!query || !query.groups || query.groups.length === 0) return "none";
	const parts = query.groups.map((g) => `${g.operator}:${g.genres.length}`);
	return `${query.conjunction}_${parts.join("_")}`;
}

function getPickActiveStmt(query: GenreConstructorQuery): SqlStatement<ReleaseItem> {
	const key = getGenreCacheKey(query);
	let stmt = pickStmtCache.get(key);
	if (stmt) return stmt;

	const genreClause = buildGenreSQLClause(query);
	const sql = `
    SELECT * FROM torrents
    WHERE status = 'active'
      AND id != @excludeId1
      AND id != @excludeId2
      ${genreClause}
      AND (@yearFrom IS NULL OR (year_end IS NOT NULL AND year_end >= @yearFrom))
      AND (@yearTo IS NULL OR (year_start IS NOT NULL AND year_start <= @yearTo))
    ORDER BY last_played ASC, RANDOM()
    LIMIT 1
  `;

	stmt = db.prepare<ReleaseItem>(sql);
	pickStmtCache.set(key, stmt);
	return stmt;
}

function getCountMatchingStmt(query: GenreConstructorQuery): SqlStatement<{ count: number }> {
	const key = getGenreCacheKey(query);
	let stmt = countStmtCache.get(key);
	if (stmt) return stmt;

	const genreClause = buildGenreSQLClause(query);
	const sql = `
    SELECT COUNT(*) AS count FROM torrents
    WHERE status = 'active'
      ${genreClause}
      AND (@yearFrom IS NULL OR (year_end IS NOT NULL AND year_end >= @yearFrom))
      AND (@yearTo IS NULL OR (year_start IS NOT NULL AND year_start <= @yearTo))
  `;

	stmt = db.prepare<{ count: number }>(sql);
	countStmtCache.set(key, stmt);
	return stmt;
}

function normalizeFilterParams(params: FilterInput | number = {}) {
	let excludeId1 = 0;
	let excludeId2 = 0;
	let yearFrom: number | null = null;
	let yearTo: number | null = null;

	if (typeof params === "number") {
		excludeId1 = params;
		return {
			excludeId1,
			excludeId2: 0,
			genreQuery: { conjunction: "AND" as const, groups: [] },
			yearFrom: null,
			yearTo: null,
		};
	}

	const parseYear = (val: unknown): number | null => {
		if (val === null || val === undefined || val === "" || String(val).toLowerCase() === "all") {
			return null;
		}
		const num = parseInt(String(val), 10);
		return Number.isInteger(num) && num > 0 ? num : null;
	};

	if (typeof params === "object" && params !== null) {
		excludeId1 = params.excludeId1 ?? 0;
		excludeId2 = params.excludeId2 ?? 0;

		const rawFrom =
			params.yearFrom !== undefined ? params.yearFrom : params.genreConstructor?.yearFrom;
		const rawTo = params.yearTo !== undefined ? params.yearTo : params.genreConstructor?.yearTo;

		if (rawFrom !== undefined || rawTo !== undefined) {
			yearFrom = parseYear(rawFrom);
			yearTo = parseYear(rawTo);
		} else if (params.year !== undefined) {
			const y = parseYear(params.year);
			yearFrom = y;
			yearTo = y;
		}
	}

	const genreQuery = normalizeGenreQuery(params.genreConstructor || params);

	if (yearFrom !== null && yearTo !== null && yearFrom > yearTo) {
		const tmp = yearFrom;
		yearFrom = yearTo;
		yearTo = tmp;
	}

	return { excludeId1, excludeId2, genreQuery, yearFrom, yearTo };
}

export interface PrevHistoryRow extends HistoryItem {
	release_title?: string | null;
	release_genre?: string | null;
	release_year?: number | null;
	release_year_start?: number | null;
	release_year_end?: number | null;
}

export const statements = {
	insertTorrent: db.prepare(`
    INSERT INTO torrents (title, magnet, genre, year, year_start, year_end)
    VALUES (@title, @magnet, @genre, @year, @year_start, @year_end)
    ON CONFLICT(magnet) DO UPDATE SET
      title = COALESCE(excluded.title, torrents.title),
      genre = COALESCE(excluded.genre, torrents.genre),
      year = COALESCE(excluded.year, torrents.year),
      year_start = COALESCE(excluded.year_start, torrents.year_start),
      year_end = COALESCE(excluded.year_end, torrents.year_end)
  `),

	pickRandomActive: {
		get: (params: FilterInput | number = {}): ReleaseItem | undefined => {
			const normalized = normalizeFilterParams(params);
			const stmt = getPickActiveStmt(normalized.genreQuery);
			const queryParams: Record<string, unknown> = {
				excludeId1: normalized.excludeId1,
				excludeId2: normalized.excludeId2,
				yearFrom: normalized.yearFrom,
				yearTo: normalized.yearTo,
			};

			for (let i = 0; i < normalized.genreQuery.groups.length; i++) {
				const grp = normalized.genreQuery.groups[i]!;
				for (let j = 0; j < grp.genres.length; j++) {
					queryParams[`g_${i}_${j}`] = grp.genres[j];
				}
			}
			return stmt.get(queryParams);
		},
	},

	pickRandomActiveBatch(params: FilterInput = {}): ReleaseItem[] {
		const normalized = normalizeFilterParams(params);
		const rawLimit = Number(params.limit ?? 8);
		const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(25, rawLimit)) : 8;

		const excludeSet = new Set<number>();
		if (normalized.excludeId1) excludeSet.add(Number(normalized.excludeId1));
		if (normalized.excludeId2) excludeSet.add(Number(normalized.excludeId2));
		if (Array.isArray(params.excludeIds)) {
			for (const id of params.excludeIds) {
				const num = Number(id);
				if (Number.isInteger(num) && num > 0) excludeSet.add(num);
			}
		}
		const excludeList = Array.from(excludeSet).slice(0, 50);

		const genreClause = buildGenreSQLClause(normalized.genreQuery);
		const excludeClause =
			excludeList.length > 0
				? `AND id NOT IN (${excludeList.map((_, idx) => `@ex_${idx}`).join(", ")})`
				: "";

		const sql = `
      SELECT id, title, magnet, genre, year, year_start, year_end, file_list, last_played
      FROM torrents
      WHERE status = 'active'
        ${excludeClause}
        ${genreClause}
        AND (@yearFrom IS NULL OR (year_end IS NOT NULL AND year_end >= @yearFrom))
        AND (@yearTo IS NULL OR (year_start IS NOT NULL AND year_start <= @yearTo))
      ORDER BY last_played ASC, RANDOM()
      LIMIT @limit
    `;

		const queryParams: Record<string, unknown> = {
			yearFrom: normalized.yearFrom,
			yearTo: normalized.yearTo,
			limit,
		};

		excludeList.forEach((val, idx) => {
			queryParams[`ex_${idx}`] = val;
		});

		for (let i = 0; i < normalized.genreQuery.groups.length; i++) {
			const grp = normalized.genreQuery.groups[i]!;
			for (let j = 0; j < grp.genres.length; j++) {
				queryParams[`g_${i}_${j}`] = grp.genres[j];
			}
		}

		return db.prepare<ReleaseItem>(sql).all(queryParams);
	},

	getTorrentById: db.prepare<ReleaseItem>(`SELECT * FROM torrents WHERE id = ?`),
	updateFileList: db.prepare(`UPDATE torrents SET file_list = ? WHERE id = ?`),
	getFileList: db.prepare<ReleaseItem>(
		`SELECT id, title, genre, year, year_start, year_end, file_list, magnet FROM torrents WHERE id = ?`,
	),
	markPlayed: db.prepare(`UPDATE torrents SET last_played = ? WHERE id = ?`),
	updateStatus: db.prepare(`UPDATE torrents SET status = ? WHERE id = ?`),
	countActive: db.prepare<{ count: number }>(
		`SELECT COUNT(*) AS count FROM torrents WHERE status = 'active'`,
	),

	countMatching: {
		get: (params: FilterInput = {}): { count: number } => {
			const normalized = normalizeFilterParams(params);
			const stmt = getCountMatchingStmt(normalized.genreQuery);
			const queryParams: Record<string, unknown> = {
				yearFrom: normalized.yearFrom,
				yearTo: normalized.yearTo,
			};

			for (let i = 0; i < normalized.genreQuery.groups.length; i++) {
				const grp = normalized.genreQuery.groups[i]!;
				for (let j = 0; j < grp.genres.length; j++) {
					queryParams[`g_${i}_${j}`] = grp.genres[j];
				}
			}
			return stmt.get(queryParams) ?? { count: 0 };
		},
	},

	getDistinctGenres(): string[] {
		const rows = rawGenresStmt.all();
		const set = new Set<string>();
		for (const r of rows) {
			if (!r.genre) continue;
			const list = normalizeGenreList(r.genre);
			for (const g of list) set.add(g);
		}
		return Array.from(set).sort((a, b) =>
			a.localeCompare(b, undefined, { sensitivity: "base" }),
		);
	},

	getDistinctYears(): number[] {
		return distinctYearsStmt.all().map((r) => r.year);
	},

	getPreviousUserHistory(
		userId = 1,
		currentHistoryId: number | null = null,
	): PrevHistoryRow | undefined {
		const baseSelect = `
      SELECT h.*, t.magnet, t.title AS release_title, t.genre AS release_genre,
             t.year AS release_year, t.year_start AS release_year_start, t.year_end AS release_year_end
      FROM play_history h
      LEFT JOIN torrents t ON t.id = h.torrent_id
    `;
		if (!currentHistoryId) {
			return (
				db
					.prepare<PrevHistoryRow>(
						`${baseSelect} WHERE h.user_id = ? ORDER BY h.played_at DESC LIMIT 1 OFFSET 1`,
					)
					.get(userId) ||
				db
					.prepare<PrevHistoryRow>(
						`${baseSelect} WHERE h.user_id = ? ORDER BY h.played_at DESC LIMIT 1`,
					)
					.get(userId)
			);
		}
		return db
			.prepare<PrevHistoryRow>(
				`${baseSelect} WHERE h.user_id = ? AND h.id < ? ORDER BY h.id DESC LIMIT 1`,
			)
			.get(userId, currentHistoryId);
	},

	getReleases(
		{
			page = 1,
			limit = 30,
			search = "",
			status = "all",
			sortBy = "title",
			order = "asc",
		}: {
			page?: number | string;
			limit?: number | string;
			search?: string;
			status?: string;
			sortBy?: string;
			order?: string;
		} = {},
		userId = 1,
	) {
		const cleanPage = Math.max(1, parseInt(String(page), 10) || 1);
		const cleanLimit = Math.min(100, Math.max(10, parseInt(String(limit), 10) || 30));
		const offset = (cleanPage - 1) * cleanLimit;

		const whereClauses = ["1=1"];
		const params: Record<string, unknown> = { limit: cleanLimit, offset, userId };

		if (status === "favorites") {
			whereClauses.push("f.id IS NOT NULL");
		} else if (status && status !== "all") {
			whereClauses.push("t.status = @status");
			params.status = status;
		}

		if (search && search.trim()) {
			whereClauses.push("(lower(t.title) LIKE @search OR lower(t.genre) LIKE @search)");
			params.search = `%${search.trim().toLowerCase()}%`;
		}

		const whereSQL = whereClauses.join(" AND ");

		const sortColMap: Record<string, string> = {
			title: "t.title",
			year: "COALESCE(t.year_start, t.year, 0)",
			last_played: "t.last_played",
			status: "t.status",
			id: "t.id",
		};
		const sortCol = sortColMap[sortBy] || "t.title";
		const sortDir = String(order).toUpperCase() === "DESC" ? "DESC" : "ASC";

		const countRow = db
			.prepare<{ total: number }>(`
      SELECT COUNT(*) AS total
      FROM torrents t
      LEFT JOIN favorites f ON f.torrent_id = t.id AND f.type = 'release' AND f.user_id = @userId
      WHERE ${whereSQL}
    `)
			.get(params);
		const total = countRow ? countRow.total : 0;

		const query = `
      SELECT t.id, t.title, t.magnet, t.genre, t.year, t.year_start, t.year_end, t.status, t.last_played,
             CASE WHEN f.id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite
      FROM torrents t
      LEFT JOIN favorites f ON f.torrent_id = t.id AND f.type = 'release' AND f.user_id = @userId
      WHERE ${whereSQL}
      ORDER BY ${sortCol} ${sortDir}
      LIMIT @limit OFFSET @offset
    `;
		const releases = db.prepare<ReleaseItem>(query).all(params);

		return {
			releases,
			total,
			page: cleanPage,
			limit: cleanLimit,
			totalPages: Math.ceil(total / cleanLimit) || 1,
		};
	},

	getReleaseCounts(userId = 1) {
		const row = db
			.prepare<{ total: number; active: number; banned: number; dead: number }>(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'banned' THEN 1 ELSE 0 END) AS banned,
        SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead
      FROM torrents
    `)
			.get();
		const favRow = db
			.prepare<{ favorites: number }>(`
      SELECT COUNT(*) AS favorites
      FROM favorites
      WHERE user_id = ? AND type = 'release'
    `)
			.get(userId);
		return {
			total: row?.total || 0,
			active: row?.active || 0,
			banned: row?.banned || 0,
			dead: row?.dead || 0,
			favorites: favRow?.favorites || 0,
		};
	},

	createGuestUser(): UserProfile {
		const rand = Math.random().toString(36).substring(2, 9);
		const email = `guest_${Date.now()}_${rand}@listener.local`;
		const res = db
			.prepare(`
      INSERT INTO users (email, display_name, oauth_provider, created_at)
      VALUES (?, 'Guest Listener', 'guest', ?)
    `)
			.run(email, Date.now());
		return {
			id: Number(res.lastInsertRowid),
			email,
			display_name: "Guest Listener",
			oauth_provider: "guest",
		};
	},

	migrateUserData(fromUserId: number, toUserId: number): void {
		if (!fromUserId || !toUserId || fromUserId === toUserId) return;
		db.prepare(`UPDATE OR IGNORE favorites SET user_id = ? WHERE user_id = ?`).run(
			toUserId,
			fromUserId,
		);
		db.prepare("DELETE FROM favorites WHERE user_id = ?").run(fromUserId);
		db.prepare("UPDATE play_history SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);

		const existingSettings = db
			.prepare("SELECT 1 FROM user_settings WHERE user_id = ?")
			.get(toUserId);
		if (!existingSettings) {
			db.prepare("UPDATE user_settings SET user_id = ? WHERE user_id = ?").run(
				toUserId,
				fromUserId,
			);
		} else {
			db.prepare("DELETE FROM user_settings WHERE user_id = ?").run(fromUserId);
		}
	},

	getUser(id = 1): UserProfile | undefined {
		return db
			.prepare<UserProfile>(
				"SELECT id, email, display_name, oauth_provider, oauth_id, avatar_url FROM users WHERE id = ?",
			)
			.get(id);
	},

	upsertOAuthUser({
		email,
		display_name,
		oauth_provider = "oauth",
		oauth_id = null,
		avatar_url = null,
	}: {
		email: string;
		display_name?: string | null;
		oauth_provider?: string;
		oauth_id?: string | null;
		avatar_url?: string | null;
	}): UserProfile {
		db.prepare(`
      INSERT INTO users (email, display_name, oauth_provider, oauth_id, avatar_url, created_at)
      VALUES (@email, @display_name, @oauth_provider, @oauth_id, @avatar_url, @created_at)
      ON CONFLICT(email) DO UPDATE SET
        display_name = COALESCE(excluded.display_name, users.display_name),
        avatar_url = COALESCE(excluded.avatar_url, users.avatar_url),
        oauth_provider = excluded.oauth_provider,
        oauth_id = COALESCE(excluded.oauth_id, users.oauth_id)
    `).run({
			email,
			display_name: display_name || email.split("@")[0],
			oauth_provider,
			oauth_id,
			avatar_url,
			created_at: Date.now(),
		});
		return db.prepare<UserProfile>("SELECT * FROM users WHERE email = ?").get(email)!;
	},

	findOrCreateGitHubUser({
		githubId,
		email,
		displayName,
		avatarUrl,
	}: {
		githubId: string;
		email?: string | null;
		displayName?: string | null;
		avatarUrl?: string | null;
	}): UserProfile {
		let user: UserProfile | undefined;
		if (githubId) {
			user = db
				.prepare<UserProfile>(
					"SELECT * FROM users WHERE oauth_provider = 'github' AND oauth_id = ?",
				)
				.get(String(githubId));
		}
		if (!user && email) {
			user = db.prepare<UserProfile>("SELECT * FROM users WHERE email = ?").get(email);
		}
		const safeEmail = email || `gh_${githubId}@users.noreply.github.com`;
		return this.upsertOAuthUser({
			email: user?.email || safeEmail,
			display_name: displayName,
			oauth_provider: "github",
			oauth_id: String(githubId),
			avatar_url: avatarUrl,
		});
	},

	getUserSettings(userId = 1): UserSettingsRow {
		const row = db
			.prepare<UserSettingsRow>("SELECT * FROM user_settings WHERE user_id = ?")
			.get(userId);
		if (row) {
			return {
				...row,
				shuffle_mode: (row.shuffle_mode ||
					(row.shuffle ? "radio" : "sequential")) as ShuffleMode,
				loop_mode: (row.loop_mode || "off") as LoopMode,
				active_device_id: row.active_device_id || null,
			};
		}
		return {
			user_id: userId,
			pinned_release_id: null,
			filter_json: null,
			player_source: "browser",
			volume: 0.9,
			playback_position: 0,
			playback_duration: 0,
			playback_state: "paused",
			shuffle: 1,
			shuffle_mode: "radio",
			loop_mode: "off",
			active_device_id: null,
			last_torrent_id: null,
			last_filename: null,
		};
	},

	updateUserSettings(
		userId = 1,
		updates: {
			pinned_release_id?: number | null;
			filter_json?: unknown;
			player_source?: string;
			volume?: number;
			playback_position?: number;
			playback_duration?: number;
			playback_state?: string;
			shuffle?: number | boolean;
			shuffle_mode?: ShuffleMode;
			loop_mode?: LoopMode;
			active_device_id?: string | null;
			last_torrent_id?: number | null;
			last_filename?: string | null;
		} = {},
	): UserSettingsRow {
		const current = this.getUserSettings(userId);
		const pinned_release_id =
			updates.pinned_release_id !== undefined
				? updates.pinned_release_id
				: current.pinned_release_id;
		const filter_json =
			updates.filter_json !== undefined
				? typeof updates.filter_json === "object" && updates.filter_json !== null
					? JSON.stringify(updates.filter_json)
					: (updates.filter_json as string | null)
				: current.filter_json;
		const player_source =
			updates.player_source !== undefined
				? updates.player_source
				: current.player_source || "browser";
		const volume =
			updates.volume !== undefined
				? Math.max(0, Math.min(1, Number(updates.volume)))
				: (current.volume ?? 0.9);
		const playback_position =
			updates.playback_position !== undefined
				? Math.max(0, Number(updates.playback_position))
				: (current.playback_position ?? 0);
		const playback_duration =
			updates.playback_duration !== undefined
				? Math.max(0, Number(updates.playback_duration))
				: (current.playback_duration ?? 0);
		const playback_state =
			updates.playback_state !== undefined
				? updates.playback_state
				: current.playback_state || "paused";
		const shuffle_mode: ShuffleMode =
			updates.shuffle_mode !== undefined
				? updates.shuffle_mode
				: updates.shuffle !== undefined
					? updates.shuffle
						? "radio"
						: "sequential"
					: current.shuffle_mode || "radio";
		const shuffle = shuffle_mode === "sequential" ? 0 : 1;
		const loop_mode: LoopMode =
			updates.loop_mode !== undefined ? updates.loop_mode : current.loop_mode || "off";
		const active_device_id =
			updates.active_device_id !== undefined
				? updates.active_device_id
				: current.active_device_id || null;
		const last_torrent_id =
			updates.last_torrent_id !== undefined ? updates.last_torrent_id : current.last_torrent_id;
		const last_filename =
			updates.last_filename !== undefined ? updates.last_filename : current.last_filename;

		db.prepare(`
      INSERT INTO user_settings (
        user_id, pinned_release_id, filter_json, player_source,
        volume, playback_position, playback_duration, playback_state,
        shuffle, shuffle_mode, loop_mode, active_device_id,
        last_torrent_id, last_filename, updated_at
      )
      VALUES (
        @user_id, @pinned_release_id, @filter_json, @player_source,
        @volume, @playback_position, @playback_duration, @playback_state,
        @shuffle, @shuffle_mode, @loop_mode, @active_device_id,
        @last_torrent_id, @last_filename, @updated_at
      )
      ON CONFLICT(user_id) DO UPDATE SET
        pinned_release_id = excluded.pinned_release_id,
        filter_json = excluded.filter_json,
        player_source = excluded.player_source,
        volume = excluded.volume,
        playback_position = excluded.playback_position,
        playback_duration = excluded.playback_duration,
        playback_state = excluded.playback_state,
        shuffle = excluded.shuffle,
        shuffle_mode = excluded.shuffle_mode,
        loop_mode = excluded.loop_mode,
        active_device_id = excluded.active_device_id,
        last_torrent_id = excluded.last_torrent_id,
        last_filename = excluded.last_filename,
        updated_at = excluded.updated_at
    `).run({
			user_id: userId,
			pinned_release_id,
			filter_json,
			player_source,
			volume,
			playback_position,
			playback_duration,
			playback_state,
			shuffle,
			shuffle_mode,
			loop_mode,
			active_device_id,
			last_torrent_id,
			last_filename,
			updated_at: Date.now(),
		});
		return this.getUserSettings(userId);
	},

	getUserFavorites(userId = 1): FavoriteItem[] {
		return db
			.prepare<FavoriteItem>(`
      SELECT f.*, t.magnet, t.title AS release_title
      FROM favorites f
      LEFT JOIN torrents t ON t.id = f.torrent_id
      WHERE f.user_id = ?
      ORDER BY f.created_at DESC
    `)
			.all(userId);
	},

	getUserHistory(userId = 1, options: number | { page?: number; limit?: number } = {}) {
		let pageNum = 1;
		let limitNum = 40;
		if (typeof options === "number") {
			limitNum = options;
		} else if (options && typeof options === "object") {
			pageNum = Math.max(1, Number(options.page) || 1);
			limitNum = Math.min(100, Math.max(1, Number(options.limit) || 40));
		}
		const offset = (pageNum - 1) * limitNum;

		const totalRow = db
			.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM play_history WHERE user_id = ?`)
			.get(userId);
		const total = totalRow ? totalRow.count : 0;

		const history = db
			.prepare<HistoryItem>(`
      SELECT h.*,
             t.magnet,
             EXISTS(SELECT 1 FROM favorites f WHERE f.user_id = @userId AND f.type = 'release' AND f.torrent_id = h.torrent_id) AS is_release_favorite,
             EXISTS(SELECT 1 FROM favorites f WHERE f.user_id = @userId AND f.type = 'track' AND f.filename = h.filename AND f.title = h.title) AS is_track_favorite
      FROM play_history h
      LEFT JOIN torrents t ON t.id = h.torrent_id
      WHERE h.user_id = @userId
      ORDER BY h.played_at DESC
      LIMIT @limit OFFSET @offset
    `)
			.all({ userId, limit: limitNum, offset });

		return {
			history,
			total,
			page: pageNum,
			limit: limitNum,
			totalPages: Math.ceil(total / limitNum) || 1,
		};
	},

	addUserHistory(
		userId = 1,
		{
			torrent_id,
			title,
			filename,
			genre = null,
			year_start = null,
			year_end = null,
		}: {
			torrent_id: number;
			title: string;
			filename: string;
			genre?: string | null;
			year_start?: number | null;
			year_end?: number | null;
		},
	) {
		return db
			.prepare(`
      INSERT INTO play_history (user_id, torrent_id, title, filename, genre, year_start, year_end, played_at)
      VALUES (@user_id, @torrent_id, @title, @filename, @genre, @year_start, @year_end, @played_at)
    `)
			.run({
				user_id: userId,
				torrent_id,
				title,
				filename,
				genre,
				year_start,
				year_end,
				played_at: Date.now(),
			});
	},

	toggleFavoriteRelease(id: number, userId = 1): 0 | 1 {
		const existing = db
			.prepare<{ id: number }>(
				"SELECT id FROM favorites WHERE user_id = ? AND type = 'release' AND torrent_id = ?",
			)
			.get(userId, id);
		if (existing) {
			db.prepare("DELETE FROM favorites WHERE id = ?").run(existing.id);
			db.prepare("UPDATE torrents SET is_favorite = 0 WHERE id = ?").run(id);
			return 0;
		}
		const rel = db.prepare<ReleaseItem>("SELECT * FROM torrents WHERE id = ?").get(id);
		db.prepare(`
      INSERT INTO favorites (user_id, type, torrent_id, title, genre, year_start, year_end, created_at)
      VALUES (?, 'release', ?, ?, ?, ?, ?, ?)
    `).run(
			userId,
			id,
			rel?.title || "Release",
			rel?.genre ?? null,
			rel?.year_start ?? null,
			rel?.year_end ?? null,
			Date.now(),
		);
		db.prepare("UPDATE torrents SET is_favorite = 1 WHERE id = ?").run(id);
		return 1;
	},

	isReleaseFavorite(torrentId: number | null | undefined, userId = 1): boolean {
		if (!torrentId) return false;
		const row = db
			.prepare("SELECT 1 FROM favorites WHERE user_id = ? AND type = 'release' AND torrent_id = ?")
			.get(userId, torrentId);
		return Boolean(row);
	},

	toggleFavoriteTrack(
		{
			title,
			filename,
			genre = null,
			year_start = null,
			year_end = null,
			torrent_id = null,
		}: {
			title: string;
			filename: string;
			genre?: string | null;
			year_start?: number | null;
			year_end?: number | null;
			torrent_id?: number | null;
		},
		userId = 1,
	): 0 | 1 {
		const existing = db
			.prepare<{ id: number }>(
				"SELECT id FROM favorites WHERE user_id = ? AND type = 'track' AND title = ? AND filename = ?",
			)
			.get(userId, title, filename);

		if (existing) {
			db.prepare("DELETE FROM favorites WHERE id = ?").run(existing.id);
			return 0;
		}
		db.prepare(`
      INSERT INTO favorites (user_id, type, torrent_id, title, filename, genre, year_start, year_end, created_at)
      VALUES (?, 'track', ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, torrent_id, title, filename, genre, year_start, year_end, Date.now());
		return 1;
	},

	isTrackFavorite(title: string, filename: string, userId = 1): boolean {
		const row = db
			.prepare(
				"SELECT 1 FROM favorites WHERE user_id = ? AND type = 'track' AND title = ? AND filename = ?",
			)
			.get(userId, title, filename);
		return Boolean(row);
	},
};

export default db;
