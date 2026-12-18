import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { describeStation, emptyStationFilter, stationFilterKey } from "../../shared/station-filter.ts";
import type { AudioFileEntry } from "../../shared/types.ts";
import { app } from "../app-controller.ts";
import { formatSpeed, formatYearRange } from "../lib/format.ts";
import { fileMatchesStatus, groupReleaseFiles, type FileGroup } from "../lib/tracks.ts";
import {
	activeStation,
	describeActiveFilter,
	isGitHubUser,
	isReleaseFavorite,
	isTrackFavorite,
	type AppState,
} from "../state/app-state.ts";
import { ExternalLink, dotClass, useApp, useCopiedFlash } from "./common.tsx";
import {
	BanIcon,
	BoltIcon,
	CheckIcon,
	ChevronIcon,
	CopyIcon,
	DiscIcon,
	DownloadIcon,
	EngineIcon,
	ExternalIcon,
	FilterIcon,
	FolderIcon,
	HeartIcon,
	LoopIcon,
	MagnetIcon,
	NextGlyph,
	NextReleaseIcon,
	PlayPauseGlyph,
	PrevGlyph,
	ShuffleIcon,
	VolumeIcon,
} from "./icons.tsx";
import { Waveform } from "./Waveform.tsx";

export function selectPlayLabel(s: AppState): string {
	if (s.mode === "demo") return "Browser Demo Mode · Playback Disabled";
	const transfer = s.remote?.transfer;
	// Only whole-file downloads (no streaming worker) make playback wait for the transfer.
	if (s.mode === "slave" && transfer?.mode === "download" && transfer.slotId === s.loadingSlotId) {
		const pct = transfer.size > 0 ? Math.min(99, Math.floor((transfer.bytes / transfer.size) * 100)) : 0;
		return `Receiving from desktop · ${pct}%`;
	}
	if (s.playLabel) return s.playLabel;
	if (s.isPlaying) return "Now Playing";
	if (s.remotePlayer) return `Playing on ${s.remotePlayer}`;
	return s.status?.hasSlot ? "Paused" : "Ready to stream";
}

/** The station chip: shows what is playing and switches between saved stations. */
function StationMenu() {
	const s = useApp((st) => ({
		label: describeActiveFilter(st.activeFilter, st.presets),
		playingKey: stationFilterKey(activeStation(st.activeFilter)),
		presets: st.presets,
		applying: st.tunerApplying,
	}));
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const onPointer = (e: PointerEvent) => {
			if (!ref.current?.contains(e.target as Node)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOpen(false);
		};
		document.addEventListener("pointerdown", onPointer);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onPointer);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);
	const allPlaying = s.playingKey === stationFilterKey(emptyStationFilter());
	const choose = (action: () => void) => {
		setOpen(false);
		action();
	};
	return (
		<div class="station-menu" ref={ref}>
			<button
				type="button"
				class="chip chip-clickable"
				title="Switch station"
				aria-haspopup="menu"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<FilterIcon width={13} height={13} />
				<span>{s.label}</span>
				<ChevronIcon width={12} height={12} />
			</button>
			{open && (
				<div class="station-popover" role="menu">
					<div class="station-popover-title">Stations</div>
					<button
						type="button"
						role="menuitemradio"
						aria-checked={allPlaying}
						class={`station-option${allPlaying ? " active" : ""}`}
						disabled={s.applying}
						onClick={() => choose(() => void app.tuneToAllReleases())}
					>
						<span class="station-option-name">All releases</span>
						<span class="station-option-desc">The whole catalog</span>
					</button>
					{s.presets.map((p) => {
						const active = stationFilterKey(p.filter) === s.playingKey;
						return (
							<button
								key={p.id}
								type="button"
								role="menuitemradio"
								aria-checked={active}
								class={`station-option${active ? " active" : ""}`}
								disabled={s.applying}
								onClick={() => choose(() => void app.tuneToPreset(p.id))}
							>
								<span class="station-option-name">{p.name}</span>
								<span class="station-option-desc">{describeStation(p.filter)}</span>
							</button>
						);
					})}
					{s.presets.length === 0 && <div class="station-popover-empty">Stations you save in the tuner show up here.</div>}
					<button
						type="button"
						role="menuitem"
						class="station-option station-option-tuner"
						onClick={() => choose(() => app.switchTab("tabConstructor"))}
					>
						<span class="station-option-name">Open tuner…</span>
						<span class="station-option-desc">Build or edit a station (G)</span>
					</button>
				</div>
			)}
		</div>
	);
}

function StageTopbar() {
	return (
		<div class="stage-topbar">
			<div class="stage-chips">
				<StationMenu />
			</div>
			<button
				type="button"
				class="btn btn-xs btn-ghost"
				title="Engine: swarm, seeding & remote devices"
				onClick={() => app.switchTab("tabEngine")}
			>
				<EngineIcon />
				Engine
			</button>
		</div>
	);
}

function DemoBanner() {
	const s = useApp((st) => ({
		mode: st.mode,
		url: st.releaseDownloadUrl,
		signedIn: isGitHubUser(st.user),
		remoteState: st.remote?.state ?? null,
	}));
	if (s.mode !== "demo") return null;
	const kicked = s.remoteState === "kicked";
	const title = !s.signedIn ? "Browser Demo Mode" : kicked ? "Disconnected by Your Desktop" : "Your Desktop Is Offline";
	const desc = !s.signedIn
		? "Browse the full release catalog, configure Radio Tuner filters, and sign in with GitHub here. Audio streams 100% locally via BitTorrent in the open-source desktop app — sign in with the same GitHub account to stream it to this device."
		: kicked
			? "Your desktop app disconnected this device. Reconnect from the Engine tab to stream again."
			: "Open Torrent Radio Desktop signed in with the same GitHub account and this device streams straight from it over WebRTC.";
	return (
		<div class="demo-banner" style={{ display: "flex" }}>
			<div class="demo-banner-main">
				<div class="demo-banner-icon">
					<DownloadIcon width={18} height={18} />
				</div>
				<div>
					<div class="demo-banner-title">
						<span>{title}</span>
						<span class="demo-tag">Playback Disabled</span>
					</div>
					<div class="demo-banner-desc">{desc}</div>
				</div>
			</div>
			<div class="demo-banner-actions">
				<button type="button" class="btn btn-sm" onClick={() => (kicked ? app.switchTab("tabEngine") : app.openDesktopPrompt())}>
					{kicked ? "Reconnect" : "How it works"}
				</button>
				<ExternalLink href={s.url} class="btn btn-sm btn-primary">
					Download Desktop App
				</ExternalLink>
			</div>
		</div>
	);
}

function Artwork() {
	const s = useApp((st) => ({ coverUrl: st.coverUrl, isPlaying: st.isPlaying, mode: st.mode }));
	const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
	const showImage = Boolean(s.coverUrl && loadedUrl === s.coverUrl && s.mode !== "demo");
	return (
		<div class={`artwork-box${s.isPlaying ? " playing" : ""}`}>
			{s.coverUrl && s.mode !== "demo" && (
				<img
					key={s.coverUrl}
					src={s.coverUrl}
					alt="Release Artwork"
					style={{ display: showImage ? "block" : "none" }}
					onLoad={() => setLoadedUrl(s.coverUrl)}
					onError={() => setLoadedUrl(null)}
				/>
			)}
			<div class="artwork-fallback" style={{ display: showImage ? "none" : "flex" }}>
				<div class="vinyl-disc" />
			</div>
		</div>
	);
}

function TrackIdentity() {
	const s = useApp((st) => ({
		label: selectPlayLabel(st),
		title: st.status?.trackTitle || st.status?.filename || "Connecting to radio stream...",
		artist: st.status?.trackArtist || (st.status?.filename ? "—" : "..."),
		fav: isTrackFavorite(st.favorites, st.status?.title, st.status?.filename, st.status?.filePath),
	}));
	return (
		<div class="track-identity">
			<div class="track-kicker">
				<span>{s.label}</span>
			</div>
			<div class="track-title-wrap">
				<h1 class="track-primary-title">{s.title}</h1>
				<button
					type="button"
					class={`btn-icon-fav${s.fav ? " active" : ""}`}
					title="Like Track (F)"
					aria-label="Like Track"
					onClick={() => void app.toggleFavoriteCurrentTrack()}
				>
					<HeartIcon width={18} height={18} />
				</button>
			</div>
			<div class="track-artist-name">{s.artist}</div>
		</div>
	);
}

const SHUFFLE_TITLES = {
	release_shuffle: "Shuffle: Release Mode (Shuffling tracks inside release) (S)",
	radio: "Shuffle: Station Radio (Random track per release) (S)",
	sequential: "Shuffle: Off (Each release plays in order) (S)",
} as const;

const LOOP_TITLES = {
	track: "Loop: Current Track (Repeating this track) (R)",
	release: "Loop: Release (Will loop back to track 1) (R)",
	off: "Loop: Off (R)",
} as const;

function VolumeControl() {
	const volume = useApp((s) => s.volume);
	return (
		<div class="transport-right desktop-only">
			<div class="volume-control-wrap">
				<div class="volume-popup">
					<span class="volume-val-badge">{Math.round(volume * 100)}%</span>
					<input
						type="range"
						class="volume-slider-vertical"
						min="0"
						max="1"
						step="0.02"
						value={volume}
						{...({ orient: "vertical" } as Record<string, string>)}
						title="Volume (↑ / ↓)"
						aria-label="Volume"
						onInput={(e) => app.setVolume(parseFloat(e.currentTarget.value))}
					/>
				</div>
				<button type="button" class="btn btn-icon-sm btn-ghost" title="Mute / Unmute (M)" aria-label="Mute" onClick={() => app.toggleMute()}>
					<VolumeIcon volume={volume} />
				</button>
			</div>
		</div>
	);
}

function Transport() {
	const s = useApp((st) => ({ isPlaying: st.isPlaying, shuffle: st.shuffleMode, loop: st.loopMode }));
	return (
		<div class="transport-bar">
			<div class="transport-center">
				<button
					type="button"
					class={`ctrl-btn${s.shuffle !== "sequential" ? " active" : ""}`}
					title={SHUFFLE_TITLES[s.shuffle]}
					aria-label="Cycle Shuffle Mode"
					onClick={() => app.cycleShuffle()}
				>
					<ShuffleIcon width={18} height={18} />
					{s.shuffle === "release_shuffle" && (
						<span class="ctrl-sub-badge" style={{ display: "inline-block" }}>
							R
						</span>
					)}
				</button>
				<button type="button" class="skip-btn" title="Previous Track (Shift + ←)" aria-label="Previous Track" onClick={() => void app.previous()}>
					<PrevGlyph />
				</button>
				<button type="button" class="play-fab" title="Play / Pause (Space)" aria-label="Play / Pause" onClick={() => app.togglePlay()}>
					<PlayPauseGlyph playing={s.isPlaying} />
				</button>
				<button type="button" class="skip-btn" title="Next Track (Shift + →)" aria-label="Next Track" onClick={() => void app.skip()}>
					<NextGlyph />
				</button>
				<button
					type="button"
					class={`ctrl-btn${s.loop !== "off" ? " active" : ""}`}
					title={LOOP_TITLES[s.loop]}
					aria-label="Cycle Loop Mode"
					onClick={() => app.cycleLoop()}
				>
					<LoopIcon width={18} height={18} />
					{s.loop === "track" && (
						<span class="ctrl-sub-badge" style={{ display: "inline-block" }}>
							1
						</span>
					)}
				</button>
			</div>
			<div class="transport-left">
				<button
					type="button"
					class={`btn btn-sm btn-ghost next-release-btn${s.shuffle === "radio" ? "" : " emphasized"}`}
					title="Skip to another release (N)"
					aria-label="Next Release"
					onClick={() => void app.nextRelease()}
				>
					<NextReleaseIcon width={15} height={15} />
					<span>Next release</span>
				</button>
			</div>
			<VolumeControl />
		</div>
	);
}

function Telemetry() {
	const s = useApp((st) => ({
		mode: st.mode,
		swarm: st.swarm,
		peers: st.status?.peers ?? 0,
		speed: formatSpeed(st.status?.downloadSpeed),
		progress: st.status?.progress ?? 0,
		nextReady: Boolean(st.status?.nextTrackReady),
		path: st.remote?.state === "connected" ? st.remote.path : null,
	}));
	const demo = s.mode === "demo";
	return (
		<div class="telemetry-strip">
			<div class="telemetry-pill" title="BitTorrent Swarm Connection Status">
				<i class={dotClass(demo ? "buffering" : s.swarm)} />
				<span>
					<strong>{s.peers}</strong> peers
				</span>
			</div>
			<div class="telemetry-pill" title="Current Download Speed">
				<BoltIcon width={12} height={12} />
				<span>{s.speed}</span>
			</div>
			<div class="telemetry-pill" title="Playback Buffer Progress">
				<DownloadIcon width={12} height={12} />
				<span>{s.progress}%</span>
			</div>
			<div class="telemetry-pill" title="Next Track Status">
				<span
					style={{
						fontWeight: 600,
						color: demo ? "var(--pin)" : s.nextReady ? "var(--accent)" : "var(--text-muted)",
					}}
				>
					{demo ? "Desktop App Required" : s.nextReady ? "Next Track Ready" : "Prefetching Next..."}
				</span>
			</div>
			{s.mode === "slave" && (
				<div class="telemetry-pill" title="WebRTC path to your desktop">
					<span style={{ color: s.path === "turn" ? "var(--pin)" : "var(--accent)", fontWeight: 600 }}>
						{s.path === "turn" ? "Remote · TURN relay" : s.path === "direct" ? "Remote · Direct" : "Remote · Linking"}
					</span>
				</div>
			)}
		</div>
	);
}

function MagnetActions({ magnet }: { magnet: string | null }) {
	const [copied, flash] = useCopiedFlash();
	if (!magnet) return null;
	return (
		<>
			<button
				type="button"
				class="btn-icon-tool"
				title="Copy Magnet Link"
				aria-label="Copy Magnet Link"
				onClick={async () => {
					if (await app.copyMagnet(magnet)) flash();
				}}
			>
				{copied ? <CheckIcon width={16} height={16} /> : <MagnetIcon width={16} height={16} />}
			</button>
			<ExternalLink href={magnet} newTab={false} class="btn-icon-tool" title="Open in Torrent Client (↗)" aria-label="Open in Torrent Client">
				<ExternalIcon width={16} height={16} />
			</ExternalLink>
		</>
	);
}

function TrackRow({
	file,
	index,
	releaseId,
	releaseTitle,
	playing,
	favorite,
}: {
	file: AudioFileEntry;
	index: number;
	releaseId: number | null;
	releaseTitle: string;
	playing: boolean;
	favorite: boolean;
}) {
	const [copied, flash] = useCopiedFlash(1500);
	return (
		<div
			class={`track-row${playing ? " playing" : ""}`}
			onClick={() => {
				if (releaseId) void app.playSpecificTrack(releaseId, file.path || file.name);
			}}
		>
			<span class="track-row-num">{index + 1}</span>
			<div class="track-row-name" title={file.name}>
				{file.name}
				{playing && (
					<span class="eq-bars">
						<i />
						<i />
						<i />
					</span>
				)}
			</div>
			<span class="track-row-size">{(file.length / (1024 * 1024)).toFixed(1)} MB</span>
			<div class="track-row-actions">
				<button
					type="button"
					class={`btn-track-action btn-track-fav${favorite ? " active" : ""}`}
					title="Like Track (F)"
					onClick={(e) => {
						e.stopPropagation();
						void app.toggleTrackFavorite(file, releaseId, releaseTitle);
					}}
				>
					<HeartIcon width={13} height={13} filled={favorite} />
				</button>
				<button
					type="button"
					class="btn-track-action btn-track-copy"
					title="Copy Track Name"
					onClick={async (e) => {
						e.stopPropagation();
						await app.copyTrackName(file.name);
						flash();
					}}
				>
					{copied ? <CheckIcon width={13} height={13} /> : <CopyIcon width={13} height={13} />}
				</button>
			</div>
		</div>
	);
}

/** Album groups for discographies; the group holding the playing track opens itself. */
export function AlbumGroups({
	groups,
	activeIndex,
	renderRow,
	autoScroll = false,
}: {
	groups: FileGroup[];
	activeIndex: number;
	renderRow: (file: AudioFileEntry, index: number) => ComponentChildren;
	autoScroll?: boolean;
}) {
	const [open, setOpen] = useState<Set<string>>(() => new Set([groups[Math.max(0, activeIndex)]?.folder ?? ""]));
	const activeFolder = activeIndex >= 0 ? groups[activeIndex]?.folder : undefined;
	const activeRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (activeFolder === undefined) return;
		setOpen((prev) => (prev.has(activeFolder) ? prev : new Set(prev).add(activeFolder)));
	}, [activeFolder]);

	useEffect(() => {
		if (!autoScroll) return;
		const timer = setTimeout(() => activeRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 80);
		return () => clearTimeout(timer);
	}, [autoScroll]);

	return (
		<>
			{groups.map((group, gIdx) => {
				const isOpen = open.has(group.folder);
				const hasPlaying = gIdx === activeIndex;
				return (
					<div
						key={group.folder}
						ref={hasPlaying ? activeRef : undefined}
						class={`album-group${isOpen ? " open" : ""}${hasPlaying ? " has-playing" : ""}`}
					>
						<div
							class="album-group-header"
							onClick={() =>
								setOpen((prev) => {
									const next = new Set(prev);
									if (next.has(group.folder)) next.delete(group.folder);
									else next.add(group.folder);
									return next;
								})
							}
						>
							<div class="album-group-title">
								<FolderIcon width={14} height={14} />
								<span>{group.folder || "Release Tracks"}</span>
							</div>
							<div class="album-group-meta">
								<span class="album-track-count">{group.items.length} tracks</span>
								<ChevronIcon class="album-chevron" />
							</div>
						</div>
						<div class="album-group-tracks">{group.items.map((file, idx) => renderRow(file, idx))}</div>
					</div>
				);
			})}
		</>
	);
}

function DrawerTracks() {
	const s = useApp((st) => ({
		drawer: st.drawer,
		filename: st.status?.filename ?? null,
		filePath: st.status?.filePath ?? null,
		releaseTitle: st.status?.title ?? "",
		favorites: st.favorites,
		url: st.releaseDownloadUrl,
		ready: st.ready,
	}));
	const drawer = s.drawer;

	if (drawer.kind === "desktop-required") {
		return (
			<div class="empty-state">
				Live BitTorrent tracklist inspection &amp; audio streaming run locally in the{" "}
				<ExternalLink href={s.url} style={{ color: "var(--accent)", fontWeight: 600 }}>
					Torrent Radio Desktop App
				</ExternalLink>
				.
			</div>
		);
	}
	if (drawer.kind === "empty") return <div class="empty-state">No audio tracks found in this release</div>;
	if (drawer.kind === "error") return <div class="empty-state">Failed to load tracklist</div>;
	if (drawer.kind !== "ready") {
		return <div class="empty-state">{drawer.kind === "loading" || !s.ready ? "Loading release tracklist..." : "Loading tracklist..."}</div>;
	}

	const title = drawer.title || s.releaseTitle;
	const groups = groupReleaseFiles(drawer.files);
	const row = (file: AudioFileEntry, index: number) => (
		<TrackRow
			key={file.path || file.name}
			file={file}
			index={index}
			releaseId={drawer.torrentId}
			releaseTitle={s.releaseTitle || title}
			playing={fileMatchesStatus(file, s)}
			favorite={isTrackFavorite(s.favorites, title, file.name, file.path)}
		/>
	);

	if (groups.length <= 1) return <>{drawer.files.map(row)}</>;
	const activeIndex = groups.findIndex((g) => g.items.some((f) => fileMatchesStatus(f, s)));
	return <AlbumGroups key={drawer.torrentId ?? "none"} groups={groups} activeIndex={activeIndex} renderRow={row} autoScroll />;
}

function ReleaseDrawer() {
	const s = useApp((st) => {
		const status = st.status;
		const drawerMagnet = st.drawer.kind === "ready" || st.drawer.kind === "empty" ? st.drawer.magnet : null;
		return {
			title: status?.releaseTitle || status?.title || "—",
			genre: status?.genre || "—",
			years: formatYearRange(status?.year_start ?? status?.year, status?.year_end ?? status?.year),
			magnet: status?.magnet || drawerMagnet || null,
			releaseFav: isReleaseFavorite(st.favorites, status?.dbId),
		};
	});
	return (
		<div class="tracklist-panel now-playing-release-drawer" id="currentReleaseDrawer">
			<div class="tracklist-panel-head now-playing-release-head">
				<div class="release-info-col">
					<div class="release-title-row">
						<DiscIcon width={18} height={18} stroke="var(--accent)" class="release-head-icon" />
						<h2 class="release-primary-title">{s.title}</h2>
					</div>
					<div class="release-meta-pills">
						<span class="meta-tag">
							Genre: <strong>{s.genre}</strong>
						</span>
						<span class="meta-tag">
							Years: <strong>{s.years}</strong>
						</span>
					</div>
				</div>

				<div class="release-icon-actions" role="toolbar" aria-label="Release Actions">
					<button
						type="button"
						class={`btn-icon-tool btn-fav-album${s.releaseFav ? " active" : ""}`}
						title="Like Release / Album (A)"
						aria-label="Like Release / Album"
						onClick={() => void app.toggleFavoriteCurrentRelease()}
					>
						<HeartIcon width={16} height={16} />
					</button>
					<button
						type="button"
						class="btn-icon-tool"
						title="Skip to another release (N)"
						aria-label="Skip to another release"
						onClick={() => void app.nextRelease()}
					>
						<NextReleaseIcon width={16} height={16} />
					</button>
					<button
						type="button"
						class="btn-icon-tool btn-tool-ban"
						title="Ban Release from Rotation (B)"
						aria-label="Ban Release from Rotation"
						onClick={() => void app.banCurrent()}
					>
						<BanIcon width={16} height={16} />
					</button>
					<MagnetActions magnet={s.magnet} />
				</div>
			</div>
			<div class="tracklist-items">
				<DrawerTracks />
			</div>
		</div>
	);
}

export function NowPlayingTab({ active }: { active: boolean }) {
	return (
		<section id="tabPlayer" class={`tab-content${active ? " active" : ""}`}>
			<div class="now-playing-stage">
				<StageTopbar />
				<DemoBanner />
				<div class="hero-card">
					<div class="hero-main">
						<Artwork />
						<TrackIdentity />
					</div>
					<Waveform />
					<Transport />
					<Telemetry />
				</div>
				<ReleaseDrawer />
			</div>
		</section>
	);
}
