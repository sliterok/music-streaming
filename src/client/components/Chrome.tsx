import type { FunctionComponent } from "preact";
import { app } from "../app-controller.ts";
import { formatReleaseCountBadge, formatSpeed, formatTime } from "../lib/format.ts";
import { isGitHubUser, isTrackFavorite, type AppState, type TabId } from "../state/app-state.ts";
import { dotClass, useApp } from "./common.tsx";
import {
	BrandIcon,
	ClockIcon,
	DatabaseIcon,
	DiscIcon,
	EngineIcon,
	HeartIcon,
	NextGlyph,
	PlayCircleIcon,
	PlayPauseGlyph,
	PrevGlyph,
	SlidersIcon,
	UserIcon,
} from "./icons.tsx";

/** Short label in the sidebar signal card. */
export function signalShortLabel(s: Pick<AppState, "mode" | "status" | "remote">): string {
	if (s.mode === "demo") return "Demo";
	if (s.mode === "slave") {
		if (s.remote?.state !== "connected") return "Linking";
		return s.remote.path === "turn" ? "TURN" : "Direct";
	}
	return s.status?.nextTrackReady ? "Ready" : "Syncing";
}

function NavItem({
	tab,
	label,
	icon: Icon,
	badge,
}: {
	tab: TabId;
	label: string;
	icon: FunctionComponent;
	badge?: string | number;
}) {
	const active = useApp((s) => s.activeTab === tab);
	return (
		<button type="button" class={`nav-item${active ? " active" : ""}`} onClick={() => app.switchTab(tab)}>
			<Icon />
			<span>{label}</span>
			{badge !== undefined && <span class="nav-badge">{badge}</span>}
		</button>
	);
}

function AccountCard() {
	const user = useApp((s) => s.user);
	const signedIn = isGitHubUser(user);
	return (
		<button type="button" class="account-card" onClick={() => void app.openAuthModal()}>
			<div class="avatar-circle">
				{signedIn ? user?.avatar_url ? <img src={user.avatar_url} alt="" /> : "GH" : <UserIcon width={15} height={15} />}
			</div>
			<div class="account-meta">
				<div class="account-name">{signedIn ? user?.display_name || user?.email : "Guest Listener"}</div>
				<div class="account-sub" style={signedIn ? { color: "var(--accent)" } : undefined}>
					{signedIn ? "GitHub Sync Active" : "Sign in to sync devices"}
				</div>
			</div>
		</button>
	);
}

function SignalCard() {
	const s = useApp((st) => ({
		mode: st.mode,
		status: st.status,
		remote: st.remote,
		swarm: st.swarm,
		active: st.activeTab === "tabEngine",
	}));
	return (
		<button
			type="button"
			class={`signal-card${s.active ? " active" : ""}`}
			title="Open the Engine tab: swarm, seeding & remote devices"
			onClick={() => app.switchTab("tabEngine")}
		>
			<div class="signal-top">
				<span style={{ display: "flex", alignItems: "center", gap: "0.45rem" }}>
					<i class={dotClass(s.mode === "demo" ? "buffering" : s.swarm)} />
					<span>P2P Signal</span>
				</span>
				<span style={{ color: "var(--accent)", fontFamily: "var(--font-mono)", fontSize: "0.68rem" }}>
					{signalShortLabel(s)}
				</span>
			</div>
			<div class="signal-metrics">
				<span>
					<strong>{s.status?.peers ?? 0}</strong> peers
				</span>
				<span>{formatSpeed(s.status?.downloadSpeed)}</span>
			</div>
		</button>
	);
}

export function Sidebar() {
	const counts = useApp((s) => ({
		favorites: s.favorites.length,
		history: s.history.total,
		releases: s.releaseCounts ? formatReleaseCountBadge(s.releaseCounts.total) : "…",
		devices: s.engineStats?.master.slaves.length ?? 0,
		mode: s.mode,
	}));
	return (
		<aside class="sidebar">
			<div class="brand">
				<div class="brand-mark">
					<BrandIcon />
				</div>
				<div class="brand-text">
					<span class="brand-name">Torrent Radio</span>
					<span class="brand-sub">P2P Audio Stream</span>
				</div>
			</div>

			<div>
				<div class="nav-section-label">Listen</div>
				<nav class="nav-list">
					<NavItem tab="tabPlayer" label="Now Playing" icon={PlayCircleIcon} />
					<NavItem tab="tabConstructor" label="Radio Tuner" icon={SlidersIcon} />
				</nav>
			</div>

			<div>
				<div class="nav-section-label">Collection</div>
				<nav class="nav-list">
					<NavItem tab="tabFavorites" label="Favorites" icon={HeartIcon} badge={counts.favorites} />
					<NavItem tab="tabHistory" label="History" icon={ClockIcon} badge={counts.history} />
					<NavItem tab="tabReleases" label="Library" icon={DatabaseIcon} badge={counts.releases} />
				</nav>
			</div>

			<div>
				<div class="nav-section-label">System</div>
				<nav class="nav-list">
					<NavItem
						tab="tabEngine"
						label="Engine"
						icon={EngineIcon}
						badge={counts.mode === "local" && counts.devices > 0 ? `${counts.devices} remote` : undefined}
					/>
				</nav>
			</div>

			<div class="sidebar-footer">
				<SignalCard />
				<div>
					<AccountCard />
				</div>
			</div>
		</aside>
	);
}

export function MobileTopbar() {
	const s = useApp((st) => ({
		mode: st.mode,
		swarm: st.swarm,
		peers: st.status?.peers ?? 0,
		user: st.user,
		pwaInstall: st.pwaInstall,
		embedded: st.embedded,
	}));
	const signedIn = isGitHubUser(s.user);
	const canInstall = !s.embedded && s.pwaInstall === "prompt";
	return (
		<header class="mobile-topbar">
			<div class="brand" style={{ padding: 0 }}>
				<div class="brand-mark" style={{ width: "28px", height: "28px", borderRadius: "8px" }}>
					<BrandIcon size={15} outerRing={false} />
				</div>
				<span class="brand-name" style={{ fontSize: "0.92rem" }}>
					Torrent Radio
				</span>
			</div>
			<div style={{ display: "flex", alignItems: "center", gap: "0.45rem" }}>
				{canInstall && (
					<button type="button" class="btn btn-xs btn-primary" onClick={() => void app.installPwa()}>
						Install
					</button>
				)}
				<button type="button" class="btn btn-xs" title="Engine" onClick={() => app.switchTab("tabEngine")}>
					<i class={dotClass(s.mode === "demo" ? "buffering" : s.swarm)} />
					<span>{s.mode === "slave" ? "Remote" : s.peers}</span>
				</button>
				<button type="button" class="btn btn-xs" onClick={() => void app.openAuthModal()}>
					{signedIn ? s.user?.display_name || "GitHub" : "Sign in"}
				</button>
			</div>
		</header>
	);
}

const MOBILE_TABS: Array<{ tab: TabId; label: string; icon: FunctionComponent }> = [
	{ tab: "tabPlayer", label: "Playing", icon: PlayCircleIcon },
	{ tab: "tabReleases", label: "Library", icon: DatabaseIcon },
	{ tab: "tabFavorites", label: "Likes", icon: HeartIcon },
	{ tab: "tabHistory", label: "History", icon: ClockIcon },
	{ tab: "tabConstructor", label: "Tuner", icon: () => <SlidersIcon withHandles={false} /> },
];

export function MobileNav() {
	const activeTab = useApp((s) => s.activeTab);
	return (
		<nav class="mobile-nav">
			{MOBILE_TABS.map(({ tab, label, icon: Icon }) => (
				<button
					key={tab}
					type="button"
					class={`mobile-nav-btn${activeTab === tab ? " active" : ""}`}
					onClick={() => app.switchTab(tab)}
				>
					<Icon />
					<span>{label}</span>
				</button>
			))}
		</nav>
	);
}

function MiniProgress() {
	const p = useApp((s) => ({
		played: s.duration > 0 ? Math.round(Math.min(100, (s.currentTime / s.duration) * 100) * 10) / 10 : 0,
		buffered: Math.round(s.bufferedFrac * 100),
	}));
	return (
		<div
			class="mini-progress-track"
			title="Seek (← / →)"
			onClick={(e) => {
				if (!app.requirePlayback()) return;
				const duration = app.audio.duration;
				if (!duration) return;
				const rect = e.currentTarget.getBoundingClientRect();
				const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
				app.seekTo(frac * duration, true);
			}}
		>
			<div class="mini-progress-buffer" style={{ width: `${p.buffered}%` }} />
			<div class="mini-progress-fill" style={{ width: `${p.played}%` }} />
		</div>
	);
}

function DockTime() {
	const text = useApp((s) => `${formatTime(s.currentTime)} / ${s.duration > 0 ? formatTime(s.duration) : "--:--"}`);
	return <span class="dock-time">{text}</span>;
}

export function MiniDock({ visible }: { visible: boolean }) {
	const s = useApp((st) => ({
		status: st.status,
		coverUrl: st.coverUrl,
		isPlaying: st.isPlaying,
		volume: st.volume,
		trackFav: isTrackFavorite(st.favorites, st.status?.title, st.status?.filename, st.status?.filePath),
	}));
	const status = s.status;
	const songTitle = status?.trackTitle || status?.filename || "Connecting...";
	const artist = status?.trackArtist || "—";
	const releaseTitle = status?.releaseTitle || status?.title || "—";
	return (
		<div class={`mini-dock${visible ? " visible" : ""}`}>
			<MiniProgress />
			<div class="dock-track" title="Return to Now Playing" onClick={() => app.switchTab("tabPlayer")}>
				<div class="dock-art">
					{s.coverUrl && <CoverImage src={s.coverUrl} />}
					<DiscIcon width={18} height={18} stroke="var(--text-muted)" />
				</div>
				<div class="dock-text">
					<div class="dock-title">{songTitle}</div>
					<div class="dock-sub">{artist && artist !== "—" ? `${artist} • ${releaseTitle}` : releaseTitle}</div>
				</div>
			</div>

			<div class="dock-controls">
				<button
					type="button"
					class="skip-btn"
					style={{ width: "34px", height: "34px" }}
					title="Previous"
					onClick={() => void app.previous()}
				>
					<PrevGlyph style={{ width: "16px", height: "16px" }} />
				</button>
				<button type="button" class="dock-play" title="Play / Pause" onClick={() => app.togglePlay()}>
					<PlayPauseGlyph playing={s.isPlaying} />
				</button>
				<button
					type="button"
					class="skip-btn"
					style={{ width: "34px", height: "34px" }}
					title="Next"
					onClick={() => void app.skip()}
				>
					<NextGlyph style={{ width: "16px", height: "16px" }} />
				</button>
			</div>

			<div class="dock-right">
				<DockTime />
				<button
					type="button"
					class={`btn btn-icon-sm btn-ghost btn-fav${s.trackFav ? " active" : ""}`}
					title="Like song"
					onClick={() => void app.toggleFavoriteCurrentTrack()}
				>
					<HeartIcon />
				</button>
				<input
					type="range"
					class="volume-slider"
					style={{ width: "70px" }}
					min="0"
					max="1"
					step="0.02"
					value={s.volume}
					title="Volume (↑ / ↓)"
					aria-label="Volume"
					onInput={(e) => app.setVolume(parseFloat(e.currentTarget.value))}
				/>
			</div>
		</div>
	);
}

/** An <img> that only shows once it has actually loaded. */
function CoverImage({ src }: { src: string }) {
	return (
		<img
			key={src}
			src={src}
			alt=""
			style={{ display: "none" }}
			onLoad={(e) => {
				e.currentTarget.style.display = "block";
			}}
			onError={(e) => {
				e.currentTarget.style.display = "none";
			}}
		/>
	);
}
