import { Fragment } from "preact";
import { useState } from "preact/hooks";
import type { AudioFileEntry, FavoriteItem, HistoryItem, ReleaseCounts, ReleaseItem } from "../../shared/types.ts";
import { app, type ReleaseFilesResult } from "../app-controller.ts";
import { formatTimeAgo, formatYearRange } from "../lib/format.ts";
import { fileMatchesName, groupReleaseFiles } from "../lib/tracks.ts";
import type { LibraryState } from "../state/app-state.ts";
import { ExternalLink, onScrollNearEnd, useApp, useCopiedFlash } from "./common.tsx";
import {
	CheckIcon,
	DiscIcon,
	ExternalIcon,
	HeartIcon,
	ListIcon,
	MagnetIcon,
	PlayGlyphSmall,
	RefreshIcon,
	SearchIcon,
	UnbanIcon,
	BanIcon,
} from "./icons.tsx";
import { AlbumGroups } from "./NowPlaying.tsx";

function CopyMagnetButton({ magnet, class: cls }: { magnet: string; class: string }) {
	const [copied, flash] = useCopiedFlash();
	return (
		<button
			type="button"
			class={cls}
			title="Copy Magnet Link"
			onClick={async (e) => {
				e.stopPropagation();
				if (await app.copyMagnet(magnet)) flash();
			}}
		>
			{copied ? <CheckIcon width={14} height={14} /> : <MagnetIcon width={14} height={14} />}
		</button>
	);
}

function OpenMagnetLink({ magnet, class: cls }: { magnet: string; class: string }) {
	return (
		<ExternalLink href={magnet} newTab={false} class={cls} title="Open in Torrent Client">
			<ExternalIcon width={14} height={14} />
		</ExternalLink>
	);
}

function RefreshButton({ onClick }: { onClick: () => void }) {
	return (
		<button type="button" class="btn btn-sm" onClick={onClick}>
			<RefreshIcon />
			Refresh
		</button>
	);
}

function playAndShow(torrentId: number | null, filename: string | null) {
	if (!torrentId) return;
	void app.playSpecificTrack(torrentId, filename);
	app.switchTab("tabPlayer");
}

// ==================== History ====================

function HistoryRow({ item }: { item: HistoryItem }) {
	return (
		<div
			class="media-row"
			onClick={(e) => {
				if (!(e.target as HTMLElement).closest(".row-actions")) playAndShow(item.torrent_id, item.filename);
			}}
		>
			<div class="media-row-left">
				<button
					type="button"
					class="row-play-btn"
					title="Play track"
					onClick={(e) => {
						e.stopPropagation();
						playAndShow(item.torrent_id, item.filename);
					}}
				>
					<svg viewBox="0 0 24 24">
						<path d="M8 5v14l11-7z" />
					</svg>
				</button>
				<div class="media-info">
					<div class="media-title" title={item.filename}>
						{item.filename}
					</div>
					<div class="media-sub">
						<strong>{item.title}</strong> · {item.genre || "Various"} · {formatYearRange(item.year_start, item.year_end)} ·{" "}
						{formatTimeAgo(item.played_at)}
					</div>
				</div>
			</div>
			<div class="row-actions">
				{item.magnet && <CopyMagnetButton magnet={item.magnet} class="btn btn-xs btn-icon-sm btn-ghost" />}
				{item.magnet && <OpenMagnetLink magnet={item.magnet} class="btn btn-xs btn-icon-sm btn-ghost" />}
				<button
					type="button"
					class="btn btn-xs btn-icon-sm btn-ghost"
					title="Find in Library"
					onClick={(e) => {
						e.stopPropagation();
						app.goToRelease(item.title);
					}}
				>
					<DiscIcon width={14} height={14} />
				</button>
			</div>
		</div>
	);
}

export function HistoryTab({ active }: { active: boolean }) {
	const h = useApp((s) => s.history);
	return (
		<section id="tabHistory" class={`tab-content${active ? " active" : ""}`}>
			<div class="page-header">
				<div>
					<h2 class="page-title">Listening History</h2>
					<p class="page-subtitle">Recently played tracks synced across your devices</p>
				</div>
				<RefreshButton onClick={() => void app.loadHistory(true)} />
			</div>
			<div class="surface-card">
				<div class="media-list history-scroll-container" onScroll={onScrollNearEnd(() => app.loadMoreHistory())}>
					{!h.loaded ? (
						<div class="empty-state">Loading history...</div>
					) : h.error && h.items.length === 0 ? (
						<div class="empty-state">Failed to load history</div>
					) : h.items.length === 0 ? (
						<div class="empty-state">No tracks played yet. Hit Play to start listening.</div>
					) : (
						h.items.map((item) => <HistoryRow key={item.id} item={item} />)
					)}
				</div>
				{h.isLoading && h.page > 1 && (
					<div class="empty-state" style={{ padding: "1rem" }}>
						Loading more tracks...
					</div>
				)}
			</div>
		</section>
	);
}

// ==================== Favorites ====================

function FavoriteRow({ item }: { item: FavoriteItem }) {
	const isTrack = item.type === "track";
	const primary = isTrack ? item.filename || item.title : item.title;
	const play = () => playAndShow(item.torrent_id, isTrack ? item.filename : null);
	return (
		<div
			class="media-row"
			onClick={(e) => {
				if (!(e.target as HTMLElement).closest(".row-actions")) play();
			}}
		>
			<div class="media-row-left">
				<button
					type="button"
					class="row-play-btn"
					title="Play"
					onClick={(e) => {
						e.stopPropagation();
						play();
					}}
				>
					<svg viewBox="0 0 24 24">
						<path d="M8 5v14l11-7z" />
					</svg>
				</button>
				<div class="media-info">
					<div class="media-title" title={primary}>
						{primary}
					</div>
					<div class="media-sub">
						{isTrack && (
							<>
								<strong>{item.title || item.release_title || "—"}</strong> ·{" "}
							</>
						)}
						{item.genre || "Various"} · {formatYearRange(item.year_start, item.year_end)} · Liked {formatTimeAgo(item.created_at)}
					</div>
				</div>
			</div>
			<div class="row-actions">
				{item.magnet && <CopyMagnetButton magnet={item.magnet} class="btn btn-xs btn-icon-sm btn-ghost" />}
				{item.magnet && <OpenMagnetLink magnet={item.magnet} class="btn btn-xs btn-icon-sm btn-ghost" />}
				<button
					type="button"
					class="btn btn-xs btn-icon-sm btn-fav-remove"
					title="Remove from Favorites"
					onClick={(e) => {
						e.stopPropagation();
						void app.removeFavorite(item);
					}}
				>
					<HeartIcon width={14} height={14} filled />
				</button>
			</div>
		</div>
	);
}

export function FavoritesTab({ active }: { active: boolean }) {
	const s = useApp((st) => ({
		favorites: st.favorites,
		loaded: st.favoritesLoaded,
		error: st.favoritesError,
		filter: st.favFilter,
	}));
	const tracks = s.favorites.filter((f) => f.type === "track");
	const releases = s.favorites.filter((f) => f.type === "release");
	const visible = s.filter === "track" ? tracks : releases;
	return (
		<section id="tabFavorites" class={`tab-content${active ? " active" : ""}`}>
			<div class="page-header">
				<div>
					<h2 class="page-title">Favorites</h2>
					<p class="page-subtitle">Saved tracks and favorite albums</p>
				</div>
				<div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
					<div class="pill-row">
						<button type="button" class={`filter-pill${s.filter === "track" ? " active" : ""}`} onClick={() => app.setFavFilter("track")}>
							Liked Songs <span class="pill-count">{tracks.length}</span>
						</button>
						<button
							type="button"
							class={`filter-pill${s.filter === "release" ? " active" : ""}`}
							onClick={() => app.setFavFilter("release")}
						>
							Liked Releases <span class="pill-count">{releases.length}</span>
						</button>
					</div>
					<RefreshButton onClick={() => void app.loadFavorites()} />
				</div>
			</div>
			<div class="surface-card">
				<div class="media-list">
					{!s.loaded ? (
						<div class="empty-state">Loading favorites...</div>
					) : s.error && s.favorites.length === 0 ? (
						<div class="empty-state">Failed to load favorites</div>
					) : visible.length === 0 ? (
						<div class="empty-state">No liked {s.filter === "track" ? "songs" : "releases"} yet.</div>
					) : (
						visible.map((item) => <FavoriteRow key={`${item.type}:${item.id}`} item={item} />)
					)}
				</div>
			</div>
		</section>
	);
}

// ==================== Library ====================

type TracklistState = { kind: "loading" } | { kind: "error" } | ReleaseFilesResult;

function LibraryTracklist({ release, state }: { release: ReleaseItem; state: TracklistState }) {
	const s = useApp((st) => ({
		currentDbId: st.status?.dbId ?? null,
		currentFile: st.status?.filename ?? null,
		url: st.releaseDownloadUrl,
	}));
	if (state.kind === "loading") {
		return (
			<div class="empty-state" style={{ padding: "1rem" }}>
				Loading tracklist...
			</div>
		);
	}
	if (state.kind === "error") {
		return (
			<div class="empty-state" style={{ padding: "1rem" }}>
				Failed to load tracks
			</div>
		);
	}
	if (state.kind === "desktop-required") {
		return (
			<div class="empty-state" style={{ padding: "1rem" }}>
				Tracklist not yet cached in catalog —{" "}
				<ExternalLink href={s.url} style={{ color: "var(--accent)", fontWeight: 600 }}>
					get the Desktop App
				</ExternalLink>{" "}
				to inspect live BitTorrent swarm metadata or open the magnet link above.
			</div>
		);
	}
	if (state.kind === "empty") {
		return (
			<div class="empty-state" style={{ padding: "1rem" }}>
				No audio files found in release
			</div>
		);
	}

	const files = state.files;
	const row = (file: AudioFileEntry, idx: number) => (
		<div
			key={file.path || file.name}
			class="track-row"
			onClick={() => {
				void app.playSpecificTrack(release.id, file.name);
				app.switchTab("tabPlayer");
			}}
		>
			<span class="track-row-num">{idx + 1}</span>
			<div class="track-row-name" title={file.name}>
				{file.name}
			</div>
			<span class="track-row-size">{(file.length / (1024 * 1024)).toFixed(1)} MB</span>
			<button type="button" class="btn btn-xs btn-icon-sm btn-primary btn-track-play" title="Play Track">
				<PlayGlyphSmall size={12} />
			</button>
		</div>
	);
	const groups = groupReleaseFiles(files);
	const activeIndex =
		s.currentDbId === release.id ? groups.findIndex((g) => g.items.some((f) => fileMatchesName(f, s.currentFile))) : -1;

	return (
		<>
			<div
				style={{
					display: "flex",
					justifyContent: "space-between",
					alignItems: "center",
					marginBottom: "0.5rem",
					padding: "0 0.35rem",
				}}
			>
				<span style={{ fontSize: "0.78rem", fontWeight: 600, color: "var(--accent)" }}>{files.length} Audio Tracks</span>
			</div>
			<div class="tracks-sublist" style={{ display: "flex", flexDirection: "column", gap: "0.15rem" }}>
				{groups.length <= 1 ? files.map(row) : <AlbumGroups groups={groups} activeIndex={activeIndex} renderRow={row} />}
			</div>
		</>
	);
}

function ReleaseCard({ release }: { release: ReleaseItem }) {
	const [tracks, setTracks] = useState<TracklistState | null>(null);
	const open = tracks !== null;
	const status = release.status ?? "active";
	const statusClass = status === "active" ? "active" : status === "banned" ? "banned" : "dead";
	const favorite = Boolean(release.is_favorite);

	const toggleTracks = async () => {
		if (open) {
			setTracks(null);
			return;
		}
		setTracks({ kind: "loading" });
		try {
			setTracks(await app.fetchReleaseFiles(release));
		} catch (err) {
			console.error("Fetch release files error", err);
			setTracks({ kind: "error" });
		}
	};

	return (
		<div class="release-card">
			<div class="release-main-row">
				<div class="release-info">
					<div class="release-card-title">{release.title}</div>
					<div class="release-card-meta">
						<span class={`badge-status ${statusClass}`}>{status}</span>
						<span>
							Years: <strong style={{ color: "var(--text-secondary)" }}>{formatYearRange(release.year_start, release.year_end)}</strong>
						</span>
						<span>Genre: {release.genre || "—"}</span>
					</div>
				</div>
				<div class="row-actions">
					<button
						type="button"
						class="btn btn-xs btn-icon-sm btn-primary"
						title="Play Release"
						onClick={() => {
							void app.playSpecificTrack(release.id);
							app.switchTab("tabPlayer");
						}}
					>
						<PlayGlyphSmall />
					</button>
					<button
						type="button"
						class={`btn btn-xs btn-icon-sm${open ? " active" : ""}`}
						title={open ? "Hide Tracklist" : "Toggle Tracklist"}
						onClick={() => void toggleTracks()}
					>
						<ListIcon width={14} height={14} />
					</button>
					{release.magnet && <CopyMagnetButton magnet={release.magnet} class="btn btn-xs btn-icon-sm" />}
					{release.magnet && <OpenMagnetLink magnet={release.magnet} class="btn btn-xs btn-icon-sm" />}
					<button
						type="button"
						class={`btn btn-xs btn-icon-sm btn-fav${favorite ? " active" : ""}`}
						title="Like Release"
						onClick={() => void app.toggleLibraryReleaseFavorite(release)}
					>
						<HeartIcon width={14} height={14} filled={favorite} />
					</button>
					{status === "banned" && (
						<button
							type="button"
							class="btn btn-xs btn-icon-sm"
							title="Unban Release"
							onClick={() => void app.updateReleaseStatus(release, "active", "Release unbanned")}
						>
							<UnbanIcon width={14} height={14} />
						</button>
					)}
					{status === "dead" && (
						<button
							type="button"
							class="btn btn-xs btn-icon-sm"
							title="Revive Release"
							onClick={() => void app.updateReleaseStatus(release, "active", "Release revived")}
						>
							<RefreshIcon width={14} height={14} />
						</button>
					)}
					{status === "active" && (
						<button
							type="button"
							class="btn btn-xs btn-icon-sm btn-danger"
							title="Ban Release"
							onClick={() => void app.updateReleaseStatus(release, "banned", "Release banned")}
						>
							<BanIcon width={14} height={14} />
						</button>
					)}
				</div>
			</div>
			<div class={`release-tracks-container${open ? " open" : ""}`}>
				{tracks && <LibraryTracklist release={release} state={tracks} />}
			</div>
		</div>
	);
}

const STATUS_PILLS: Array<{ status: LibraryState["status"]; label: string; count: keyof ReleaseCounts }> = [
	{ status: "all", label: "All", count: "total" },
	{ status: "active", label: "Active", count: "active" },
	{ status: "favorites", label: "Favorites", count: "favorites" },
	{ status: "banned", label: "Banned", count: "banned" },
	{ status: "dead", label: "Dead", count: "dead" },
];

export function LibraryTab({ active }: { active: boolean }) {
	const s = useApp((st) => ({ library: st.library, counts: st.releaseCounts }));
	const lib = s.library;
	return (
		<section id="tabReleases" class={`tab-content${active ? " active" : ""}`}>
			<div class="page-header">
				<div>
					<h2 class="page-title">Release Library</h2>
					<p class="page-subtitle">Browse, inspect tracklists, play albums, or curate your torrent index</p>
				</div>
			</div>

			<div class="surface-card">
				<div class="library-toolbar">
					<div class="pill-row">
						{STATUS_PILLS.map((pill) => (
							<button
								key={pill.status}
								type="button"
								class={`filter-pill${lib.status === pill.status ? " active" : ""}`}
								onClick={() => app.setLibraryStatus(pill.status)}
							>
								{pill.label} <span class="pill-count">{(s.counts?.[pill.count] ?? 0).toLocaleString()}</span>
							</button>
						))}
					</div>

					<div class="search-sort-row">
						<div class="search-input-wrap">
							<SearchIcon />
							<input
								type="text"
								placeholder="Search by artist, release title, or genre..."
								autocomplete="off"
								value={lib.search}
								onInput={(e) => app.setLibrarySearch(e.currentTarget.value)}
							/>
						</div>
						<select aria-label="Sort releases" value={lib.sort} onChange={(e) => app.setLibrarySort(e.currentTarget.value)}>
							<option value="title:asc">Title (A → Z)</option>
							<option value="title:desc">Title (Z → A)</option>
							<option value="year:desc">Year (Newest)</option>
							<option value="year:asc">Year (Oldest)</option>
							<option value="last_played:desc">Recently Played</option>
							<option value="status:asc">Status</option>
						</select>
					</div>
				</div>

				<div class="releases-scroll-container" onScroll={onScrollNearEnd(() => app.loadMoreReleases())}>
					{lib.loaded && !lib.isLoading && lib.items.length === 0 ? (
						<div class="empty-state">No releases matched your search</div>
					) : (
						lib.items.map((release) => <ReleaseCard key={release.id} release={release} />)
					)}
				</div>
				{lib.isLoading && (
					<div class="empty-state" style={{ padding: "1rem" }}>
						Loading more releases...
					</div>
				)}
			</div>
		</section>
	);
}

// ==================== Radio tuner ====================

function describeTuner(t: { conjunction: string; groups: Array<{ operator: string; genres: string[] }>; yearFrom: number | null; yearTo: number | null }) {
	const nonEmpty = t.groups.filter((g) => g.genres.length > 0);
	let preview =
		nonEmpty.length === 0
			? "All genres"
			: nonEmpty.map((g) => `(${g.genres.join(` ${g.operator} `)})`).join(` ${t.conjunction} `);
	if (t.yearFrom || t.yearTo) preview += ` [${t.yearFrom || "…"}–${t.yearTo || "…"}]`;
	return preview;
}

export function TunerTab({ active }: { active: boolean }) {
	const s = useApp((st) => ({ tuner: st.tuner, genres: st.genres, count: st.tunerCount, applying: st.tunerApplying }));
	const tuner = s.tuner;
	return (
		<section id="tabConstructor" class={`tab-content${active ? " active" : ""}`}>
			<div class="page-header">
				<div>
					<h2 class="page-title">Radio Tuner</h2>
					<p class="page-subtitle">Build boolean genre and era rules to shape the radio rotation</p>
				</div>
				<div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
					<button type="button" class="btn btn-sm" onClick={() => app.resetTuner()}>
						Reset Rules
					</button>
					<button type="button" class="btn btn-sm btn-primary" onClick={() => app.addTunerGroup()}>
						+ Add Genre Group
					</button>
				</div>
			</div>

			<div class="tuner-grid">
				<div class="tuner-bar">
					<div class="year-range-row">
						<span style={{ fontSize: "0.84rem", fontWeight: 600, color: "#fff" }}>Era Window</span>
						<input
							type="number"
							placeholder="From (1993)"
							min="1980"
							max="2030"
							value={tuner.yearFrom ?? ""}
							onInput={(e) => app.setTunerYear("from", e.currentTarget.value)}
						/>
						<span style={{ color: "var(--text-muted)", fontSize: "0.82rem" }}>to</span>
						<input
							type="number"
							placeholder="To (1998)"
							min="1980"
							max="2030"
							value={tuner.yearTo ?? ""}
							onInput={(e) => app.setTunerYear("to", e.currentTarget.value)}
						/>
						<button type="button" class="btn btn-xs" onClick={() => app.clearTunerYears()}>
							Clear
						</button>
					</div>

					<div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
						<span style={{ fontSize: "0.8rem", color: "var(--text-secondary)" }}>Combine Groups:</span>
						<select
							value={tuner.conjunction}
							onChange={(e) => app.setTunerConjunction(e.currentTarget.value === "OR" ? "OR" : "AND")}
						>
							<option value="AND">AND (Match all groups)</option>
							<option value="OR">OR (Match any group)</option>
						</select>
					</div>
				</div>

				<div class="constructor-groups">
					{tuner.groups.length === 0 ? (
						<div class="surface-card empty-state">
							No genre groups active — playing across the entire catalog.
							<br />
							Click <strong style={{ color: "#fff" }}>+ Add Genre Group</strong> to focus your station.
						</div>
					) : (
						tuner.groups.map((group, gIdx) => (
							<Fragment key={gIdx}>
								{gIdx > 0 && <div class="between-groups-divider">{tuner.conjunction}</div>}
								<div class="constructor-group">
									<div class="group-header">
										<span style={{ fontSize: "0.88rem", fontWeight: 600, color: "#fff" }}>Genre Group {gIdx + 1}</span>
										<div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
											<span style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>Match:</span>
											<select
												style={{ padding: "0.3rem 0.55rem", fontSize: "0.8rem" }}
												value={group.operator}
												onChange={(e) => app.setTunerGroupOperator(gIdx, e.currentTarget.value === "AND" ? "AND" : "OR")}
											>
												<option value="OR">ANY (OR)</option>
												<option value="AND">ALL (AND)</option>
											</select>
											<button type="button" class="btn btn-xs btn-danger" onClick={() => app.removeTunerGroup(gIdx)}>
												Remove
											</button>
										</div>
									</div>
									<div class="group-pills">
										{group.genres.length === 0 ? (
											<span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}>Select genres from the dropdown below...</span>
										) : (
											group.genres.map((genre, genreIdx) => (
												<span key={genre} class="constructor-pill">
													{genre}{" "}
													<button type="button" aria-label="Remove" onClick={() => app.removeTunerGenre(gIdx, genreIdx)}>
														✕
													</button>
												</span>
											))
										)}
									</div>
									<div>
										<select
											style={{ width: "100%" }}
											value=""
											onChange={(e) => {
												const value = e.currentTarget.value;
												e.currentTarget.value = "";
												app.addTunerGenre(gIdx, value);
											}}
										>
											<option value="">+ Add genre to this group...</option>
											{s.genres.map((g) => (
												<option key={g} value={g}>
													{g}
												</option>
											))}
										</select>
									</div>
								</div>
							</Fragment>
						))
					)}
				</div>

				<div class="query-preview-card">
					<div style={{ minWidth: 0, flex: 1 }}>
						<div
							style={{
								fontSize: "0.72rem",
								textTransform: "uppercase",
								letterSpacing: "0.08em",
								color: "var(--text-muted)",
								fontWeight: 600,
							}}
						>
							Active Rotation Expression
						</div>
						<div class="query-code">{describeTuner(tuner)}</div>
						<div style={{ fontSize: "0.8rem", marginTop: "0.35rem", color: "var(--text-secondary)" }}>
							Matching pool:{" "}
							<strong style={{ color: s.count === null ? undefined : s.count > 0 ? "var(--accent)" : "var(--danger)" }}>
								{s.count === null ? "Calculating..." : `${s.count.toLocaleString()} releases`}
							</strong>
						</div>
					</div>
					<button
						type="button"
						class="btn btn-primary"
						disabled={s.applying || s.count === 0}
						onClick={() => void app.applyTuner()}
					>
						Tune Radio Station
					</button>
				</div>
			</div>
		</section>
	);
}
