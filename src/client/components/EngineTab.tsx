import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ConnectedSlaveInfo, SeedingConfig, SeedingMode, TorrentEntryStats, TransportPath } from "../../shared/types.ts";
import { app } from "../app-controller.ts";
import type { DataSaverSetting } from "../bridge/slave-bridge.ts";
import { formatBytes, formatDuration, formatRate, formatTimeAgo } from "../lib/format.ts";
import { isGitHubUser } from "../state/app-state.ts";
import { ExternalLink, useApp } from "./common.tsx";
import { BrandIcon, DeviceIcon, DownloadIcon, UploadIcon } from "./icons.tsx";

const MB = 1024 * 1024;
const GB = 1024 * MB;

function Stat({ label, value, sub }: { label: string; value: string | number; sub?: string }) {
	return (
		<div class="engine-stat">
			<div class="engine-stat-label">{label}</div>
			<div class="engine-stat-value">{value}</div>
			{sub && <div class="engine-stat-sub">{sub}</div>}
		</div>
	);
}

function PathBadge({ path }: { path: TransportPath }) {
	const label = path === "turn" ? "TURN relay" : path === "direct" ? "Direct" : "Connecting";
	return <span class={`path-badge ${path}`}>{label}</span>;
}

function Progress({ value }: { value: number }) {
	return (
		<div class="engine-progress">
			<div style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
		</div>
	);
}

// ==================== Master (desktop) ====================

function SlaveRow({ slave }: { slave: ConnectedSlaveInfo }) {
	const transfer = slave.currentTransfer;
	return (
		<div class="engine-row">
			<div class="engine-row-icon">
				<DeviceIcon width={16} height={16} />
			</div>
			<div class="engine-row-main">
				<div class="engine-row-title">
					{slave.deviceName}
					<PathBadge path={slave.transportPath} />
				</div>
				<div class="engine-row-sub" title={slave.userAgent}>
					{formatRate(slave.transferRateBps)} · {formatBytes(slave.bytesSent)} sent
					{slave.rttMs !== null && ` · ${Math.round(slave.rttMs)} ms RTT`} · connected {formatTimeAgo(slave.connectedAt)}
				</div>
				{transfer && (
					<div class="engine-row-transfer">
						<span>
							Streaming {transfer.kind === "cover" ? "cover art" : transfer.name} · {formatBytes(transfer.bytes)} sent of{" "}
							{formatBytes(transfer.size)}
						</span>
						<Progress value={transfer.size > 0 ? (transfer.bytes / transfer.size) * 100 : 0} />
					</div>
				)}
			</div>
			<button type="button" class="btn btn-xs btn-danger" onClick={() => void app.kickSlave(slave.peerId, slave.deviceName)}>
				Disconnect
			</button>
		</div>
	);
}

function RemoteDevicesCard() {
	const s = useApp((st) => ({ master: st.engineStats?.master ?? null, user: st.user }));
	const master = s.master;
	if (!master) return null;
	const signedIn = isGitHubUser(s.user);

	let badge: { label: string; cls: string };
	let note: ComponentChildren;
	switch (master.state) {
		case "unavailable":
			badge = { label: "Unavailable", cls: "danger" };
			note = "WebRTC isn't available in this build of the desktop app, so other devices can't stream from it.";
			break;
		case "signed-out":
			badge = { label: "Signed out", cls: "muted" };
			note = signedIn ? (
				"Linking this desktop to your GitHub account…"
			) : (
				<>
					Sign in with GitHub to let your phone or another browser stream from this desktop.{" "}
					<button type="button" class="btn btn-xs btn-primary" onClick={() => void app.openAuthModal()}>
						Sign in
					</button>
				</>
			);
			break;
		case "connecting":
			badge = { label: "Connecting", cls: "warn" };
			note = "Connecting to the signaling server…";
			break;
		case "online":
			badge = { label: "Online", cls: "ok" };
			note = (
				<>
					Devices signed in as <strong>{s.user?.display_name || "you"}</strong> can stream from this desktop.{" "}
					{master.turnConfigured
						? "A TURN relay is available for networks that block direct connections."
						: "No TURN relay is configured on the server, so devices behind strict NATs may not connect."}
				</>
			);
			break;
		default:
			badge = { label: "Offline", cls: "danger" };
			note = (
				<>
					{master.error || "Signaling connection lost."}{" "}
					<button type="button" class="btn btn-xs" onClick={() => void app.reclaimMaster()}>
						{master.error?.includes("Another") ? "Stream from this desktop" : "Retry"}
					</button>
				</>
			);
	}

	return (
		<div class="surface-card engine-card">
			<div class="engine-card-head">
				<div>
					<h3 class="engine-card-title">Remote Devices</h3>
					<p class="engine-card-sub">Phones and browsers streaming from this desktop over WebRTC</p>
				</div>
				<span class={`engine-badge ${badge.cls}`}>{badge.label}</span>
			</div>
			<p class="engine-note">{note}</p>
			<div class="engine-list">
				{master.slaves.length === 0 ? (
					<div class="empty-state" style={{ padding: "1rem" }}>
						No devices connected.
					</div>
				) : (
					master.slaves.map((slave) => <SlaveRow key={slave.peerId} slave={slave} />)
				)}
			</div>
		</div>
	);
}

const SEEDING_OPTIONS: Array<{ mode: SeedingMode; label: string; note: string }> = [
	{ mode: "disabled", label: "Disabled", note: "Download only: nothing is uploaded back to the swarm." },
	{ mode: "current", label: "Current file", note: "Seed only the release that is playing right now." },
	{ mode: "last_n", label: "Last N files", note: "Keep seeding the most recently played releases from memory." },
	{ mode: "max_bytes", label: "Up to size", note: "Keep seeding recent releases until the cache reaches the size limit." },
];

const ROLE_LABELS: Record<TorrentEntryStats["role"], string> = {
	current: "Playing",
	next: "Prefetched",
	cached: "Cached",
	retiring: "Retiring",
};

function SeedingCard() {
	const seeding = useApp((st) => st.engineStats?.seeding ?? null);
	const [draft, setDraft] = useState<SeedingConfig | null>(null);
	const [sizeUnit, setSizeUnit] = useState<"MB" | "GB">("MB");

	useEffect(() => {
		if (!seeding || draft) return;
		setDraft(seeding.config);
		setSizeUnit(seeding.config.maxBytes >= GB && seeding.config.maxBytes % GB === 0 ? "GB" : "MB");
	}, [seeding, draft]);

	if (!seeding || !draft) return null;
	const config = seeding.config;
	const dirty = draft.mode !== config.mode || draft.maxFiles !== config.maxFiles || draft.maxBytes !== config.maxBytes;
	const unitBytes = sizeUnit === "GB" ? GB : MB;
	const option = SEEDING_OPTIONS.find((o) => o.mode === draft.mode);

	return (
		<div class="surface-card engine-card">
			<div class="engine-card-head">
				<div>
					<h3 class="engine-card-title">Seeding</h3>
					<p class="engine-card-sub">Give back to the swarm from the in-memory cache. Off by default.</p>
				</div>
				<span class={`engine-badge ${config.mode === "disabled" ? "muted" : "ok"}`}>
					{config.mode === "disabled" ? "Off" : `↑ ${formatRate(seeding.uploadSpeed)}`}
				</span>
			</div>

			<div class="pill-row">
				{SEEDING_OPTIONS.map((o) => (
					<button
						key={o.mode}
						type="button"
						class={`filter-pill${draft.mode === o.mode ? " active" : ""}`}
						onClick={() => setDraft({ ...draft, mode: o.mode })}
					>
						{o.label}
					</button>
				))}
			</div>
			<p class="engine-note">{option?.note}</p>

			<div class="engine-form-row">
				{draft.mode === "last_n" && (
					<label class="engine-field">
						<span>Keep the last</span>
						<input
							type="number"
							min="1"
							max="500"
							value={draft.maxFiles}
							onInput={(e) => setDraft({ ...draft, maxFiles: Math.max(1, Math.min(500, parseInt(e.currentTarget.value, 10) || 1)) })}
						/>
						<span>releases</span>
					</label>
				)}
				{draft.mode === "max_bytes" && (
					<label class="engine-field">
						<span>Up to</span>
						<input
							type="number"
							min="1"
							step="1"
							value={Math.round((draft.maxBytes / unitBytes) * 10) / 10}
							onInput={(e) => {
								const value = parseFloat(e.currentTarget.value);
								if (Number.isFinite(value) && value > 0) setDraft({ ...draft, maxBytes: Math.round(value * unitBytes) });
							}}
						/>
						<select value={sizeUnit} onChange={(e) => setSizeUnit(e.currentTarget.value === "GB" ? "GB" : "MB")}>
							<option value="MB">MB</option>
							<option value="GB">GB</option>
						</select>
					</label>
				)}
				<div style={{ display: "flex", gap: "0.5rem", marginLeft: "auto" }}>
					{dirty && (
						<button type="button" class="btn btn-sm" onClick={() => setDraft(config)}>
							Revert
						</button>
					)}
					<button type="button" class="btn btn-sm btn-primary" disabled={!dirty} onClick={() => void app.setSeedingConfig(draft)}>
						Save
					</button>
				</div>
			</div>

			<div class="engine-grid compact">
				<Stat label="Uploaded" value={formatBytes(seeding.sessionUploadedBytes)} sub="this session" />
				<Stat label="Downloaded" value={formatBytes(seeding.sessionDownloadedBytes)} sub="this session" />
				<Stat label="Seed cache" value={formatBytes(seeding.cacheBytes)} sub={`${seeding.cachedFiles} cached releases`} />
				<Stat label="In memory" value={formatBytes(seeding.memoryBytes)} sub="all live torrents" />
			</div>

			<div class="engine-card-head" style={{ marginTop: "0.9rem" }}>
				<div class="engine-card-sub">Torrents in memory</div>
				<button type="button" class="btn btn-xs" disabled={seeding.cachedFiles === 0} onClick={() => void app.clearSeedCache()}>
					Clear cache
				</button>
			</div>
			<div class="engine-list">
				{seeding.entries.length === 0 ? (
					<div class="empty-state" style={{ padding: "1rem" }}>
						Nothing loaded yet.
					</div>
				) : (
					seeding.entries.map((entry) => (
						<div class="engine-row" key={entry.infoHash}>
							<div class="engine-row-main">
								<div class="engine-row-title">
									<span class="engine-row-name" title={entry.files.join("\n") || entry.title}>
										{entry.title}
									</span>
									<span class={`role-badge ${entry.role}`}>{ROLE_LABELS[entry.role]}</span>
									{entry.uploadsAllowed && <span class="role-badge seeding">Seeding</span>}
								</div>
								<div class="engine-row-sub">
									{formatBytes(entry.cachedBytes)} cached · ↓ {formatBytes(entry.downloadedBytes)} · ↑ {formatBytes(entry.uploadedBytes)} ·{" "}
									{entry.peers} peers / {entry.seeds} seeds
									{entry.uploadSpeed > 0 && ` · ↑ ${formatRate(entry.uploadSpeed)}`}
								</div>
							</div>
							{entry.role === "cached" && (
								<button type="button" class="btn btn-xs" onClick={() => void app.removeCachedTorrent(entry.infoHash)}>
									Remove
								</button>
							)}
						</div>
					))
				)}
			</div>
		</div>
	);
}

function MasterView() {
	const s = useApp((st) => ({ stats: st.engineStats, error: st.engineStatsError }));
	if (!s.stats) {
		return (
			<div class="surface-card empty-state">{s.error ? `Local engine unavailable: ${s.error}` : "Connecting to the local engine..."}</div>
		);
	}
	const { engine, seeding } = s.stats;
	return (
		<>
			<div class="engine-grid">
				<Stat label="Peers" value={engine.peers} sub={`${engine.seeds} seeds`} />
				<Stat label="Download" value={formatRate(engine.downloadSpeed)} sub={`${formatBytes(seeding.sessionDownloadedBytes)} this session`} />
				<Stat label="Upload" value={formatRate(engine.uploadSpeed)} sub={`${formatBytes(seeding.sessionUploadedBytes)} this session`} />
				<Stat label="Torrents" value={engine.activeTorrents} sub={engine.prefetchReady ? "next track prefetched" : "prefetching next…"} />
				<Stat label="Cache" value={formatBytes(seeding.memoryBytes)} sub={`${formatBytes(seeding.cacheBytes)} kept for seeding`} />
				<Stat label="Uptime" value={formatDuration(engine.uptimeSec)} sub={`${engine.runtime} · ${engine.shell}`} />
			</div>

			<div class="surface-card engine-card">
				<div class="engine-kv">
					<span>Now</span>
					<strong>{engine.currentTitle || "—"}</strong>
				</div>
				<div class="engine-kv">
					<span>Next</span>
					<strong>{engine.nextTitle || (engine.prefetchReady ? "—" : "Prefetching…")}</strong>
				</div>
				<div class="engine-kv">
					<span>Queue</span>
					<strong>{engine.candidateCount} candidate releases</strong>
				</div>
			</div>

			<RemoteDevicesCard />
			<SeedingCard />
		</>
	);
}

// ==================== Slave (remote browser) ====================

function SlaveView() {
	const s = useApp((st) => ({ remote: st.remote, status: st.status }));
	const remote = s.remote;
	if (!remote) return null;
	const connected = remote.state === "connected";
	const transfer = remote.transfer;
	return (
		<>
			<div class="surface-card engine-card">
				<div class="engine-card-head">
					<div>
						<h3 class="engine-card-title">{remote.masterName || "Your desktop"}</h3>
						<p class="engine-card-sub">This device streams from your desktop's BitTorrent engine over WebRTC.</p>
					</div>
					<span class={`engine-badge ${remote.masterOnline ? "ok" : "danger"}`}>{remote.masterOnline ? "Desktop online" : "Desktop offline"}</span>
				</div>
				<div class="engine-grid compact">
					<Stat label="Link" value={connected ? "Connected" : remote.state === "kicked" ? "Disconnected" : "Connecting"} sub={connected ? undefined : remote.error ?? undefined} />
					<Stat label="Path" value={connected ? (remote.path === "turn" ? "TURN relay" : "Direct") : "—"} sub={remote.rttMs !== null ? `${remote.rttMs} ms RTT` : undefined} />
					<Stat label="Received" value={formatBytes(remote.bytesReceived)} sub={formatRate(remote.rateBps)} />
					<Stat label="Swarm" value={`${s.status?.peers ?? 0} peers`} sub={`↓ ${formatRate(s.status?.downloadSpeed)}`} />
				</div>
				{transfer && (
					<div class="engine-row-transfer" style={{ marginTop: "0.75rem" }}>
						<span>
							{transfer.mode === "download" ? "Downloading" : "Streaming"} {transfer.name} · {formatBytes(transfer.bytes)} of{" "}
							{formatBytes(transfer.size)} received
						</span>
						<Progress value={transfer.size > 0 ? (transfer.bytes / transfer.size) * 100 : 0} />
					</div>
				)}
				{(remote.state === "kicked" || (!connected && remote.error)) && (
					<div style={{ marginTop: "0.75rem" }}>
						<button type="button" class="btn btn-sm btn-primary" onClick={() => app.reconnectRemote()}>
							Reconnect
						</button>
					</div>
				)}
			</div>
			<DataSaverCard />
		</>
	);
}

const DATA_SAVER_OPTIONS: Array<{ value: DataSaverSetting; label: string }> = [
	{ value: "auto", label: "Auto" },
	{ value: "on", label: "Always" },
	{ value: "off", label: "Off" },
];

function DataSaverCard() {
	const s = useApp((st) => ({
		setting: st.remote?.dataSaverSetting ?? "auto",
		active: st.remote?.dataSaver ?? false,
		streaming: st.remote?.streaming ?? true,
	}));
	return (
		<div class="surface-card engine-card">
			<div class="engine-card-head">
				<div>
					<h3 class="engine-card-title">Mobile Data</h3>
					<p class="engine-card-sub">How much audio this device fetches ahead from your desktop</p>
				</div>
				<span class={`engine-badge ${s.active ? "warn" : "muted"}`}>{s.active ? "Saving data" : "Normal"}</span>
			</div>
			<div class="pill-row">
				{DATA_SAVER_OPTIONS.map((o) => (
					<button
						key={o.value}
						type="button"
						class={`filter-pill${s.setting === o.value ? " active" : ""}`}
						onClick={() => app.setDataSaver(o.value)}
					>
						{o.label}
					</button>
				))}
			</div>
			<p class="engine-note">
				{s.setting === "auto"
					? "Saves data on cellular or when your phone's data saver is on. "
					: s.setting === "on"
						? "Always saving data. "
						: "Never limited. "}
				{s.active
					? "Tracks stream about 20 seconds ahead and the next track's first few hundred KB load only near the end of the current one."
					: "Tracks stream about a minute ahead and the next track's start is fetched early, so skipping is instant."}
				{!s.streaming && " This browser can't stream progressively, so each track is downloaded whole before it plays."}
			</p>
		</div>
	);
}

// ==================== Demo ====================

function DemoView() {
	const s = useApp((st) => ({ user: st.user, remote: st.remote, url: st.releaseDownloadUrl }));
	const signedIn = isGitHubUser(s.user);
	const kicked = s.remote?.state === "kicked";
	return (
		<div class="surface-card engine-card">
			<div class="engine-card-head">
				<div>
					<h3 class="engine-card-title">{signedIn ? (kicked ? "Disconnected by your desktop" : "Your desktop is offline") : "No engine on this device"}</h3>
					<p class="engine-card-sub">
						{signedIn
							? "Start Torrent Radio Desktop signed in with the same GitHub account and this page connects to it automatically."
							: "Audio streams from a BitTorrent engine in the desktop app. Sign in with GitHub to stream it to this browser or your phone."}
					</p>
				</div>
				<span class="engine-badge muted">Demo</span>
			</div>
			<div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
				{!signedIn && (
					<button type="button" class="btn btn-sm" onClick={() => void app.openAuthModal()}>
						Sign in with GitHub
					</button>
				)}
				{kicked && (
					<button type="button" class="btn btn-sm" onClick={() => app.reconnectRemote()}>
						Reconnect
					</button>
				)}
				<ExternalLink href={s.url} class="btn btn-sm btn-primary">
					Download Desktop App
				</ExternalLink>
			</div>
		</div>
	);
}

function PwaInstallCard() {
	const s = useApp((st) => ({ pwa: st.pwaInstall, embedded: st.embedded }));
	if (s.embedded || (s.pwa !== "prompt" && s.pwa !== "ios-manual")) return null;
	return (
		<div class="surface-card engine-card">
			<div class="engine-card-head">
				<div>
					<h3 class="engine-card-title">Install Mobile App</h3>
					<p class="engine-card-sub">Run Torrent Radio full-screen from your home screen</p>
				</div>
				<span class="engine-badge ok">PWA</span>
			</div>
			{s.pwa === "prompt" ? (
				<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", flexWrap: "wrap" }}>
					<p class="engine-note" style={{ margin: 0 }}>
						Install Torrent Radio as an app for full-screen playback and quick launch.
					</p>
					<button type="button" class="btn btn-sm btn-primary" onClick={() => void app.installPwa()}>
						Install App
					</button>
				</div>
			) : (
				<p class="engine-note" style={{ margin: 0 }}>
					On iPhone / iPad, tap Safari's <strong>Share</strong> button and choose <strong>Add to Home Screen</strong> to install Torrent
					Radio as a full-screen app.
				</p>
			)}
		</div>
	);
}

function PairedEnginesCard() {
	const s = useApp((st) => ({ user: st.user, engines: st.pairedEngines }));
	if (!isGitHubUser(s.user)) return null;
	const origin = window.location.origin;
	return (
		<div class="surface-card engine-card">
			<div class="engine-card-head">
				<div>
					<h3 class="engine-card-title">Headless Engines</h3>
					<p class="engine-card-sub">Linux / server instances paired to your GitHub account</p>
				</div>
				<span class="engine-badge muted">{s.engines.length} linked</span>
			</div>
			<p class="engine-note">
				Run <code>pnpm start:local {origin} --pair</code> on a headless machine and open the printed link here to stream from it without
				logging in on that machine.
			</p>
			<div class="engine-list">
				{s.engines.length === 0 ? (
					<div class="empty-state" style={{ padding: "0.9rem" }}>
						No headless engines paired yet.
					</div>
				) : (
					s.engines.map((eng) => (
						<div class="engine-row" key={eng.id}>
							<div class="engine-row-icon">
								<DeviceIcon width={16} height={16} />
							</div>
							<div class="engine-row-main">
								<div class="engine-row-title">
									<span>{eng.name}</span>
									{eng.online && <span class="role-badge seeding">Online</span>}
								</div>
								<div class="engine-row-sub">
									Linked {formatTimeAgo(eng.created_at)}
									{eng.last_used_at ? ` · active ${formatTimeAgo(eng.last_used_at)}` : ""}
								</div>
							</div>
							<button
								type="button"
								class="btn btn-xs btn-danger"
								onClick={() => void app.revokePairedEngine(eng.id, eng.name)}
							>
								Revoke
							</button>
						</div>
					))
				)}
			</div>
		</div>
	);
}

function SignalPathCard() {
	return (
		<div class="surface-card engine-card">
			<div class="engine-card-head">
				<div>
					<h3 class="engine-card-title" style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
						<span style={{ color: "var(--accent)", display: "inline-flex" }}>
							<BrandIcon size={16} />
						</span>
						Signal Path &amp; Architecture
					</h3>
				</div>
			</div>
			<div style={{ fontSize: "0.86rem", color: "var(--text-secondary)", lineHeight: 1.6 }}>
				<div class="oauth-box">
					<strong style={{ color: "#fff" }}>1. Local Desktop P2P Engine (Zero Server Traffic)</strong>
					<p style={{ margin: "0.35rem 0 0 0" }}>
						The desktop app runs a BitTorrent streamer on <code>127.0.0.1</code>, secured with a per-launch random token, and
						connects directly to TCP, uTP and DHT peers. Closing the window keeps it in the system tray; Quit from the tray stops
						the engine.
					</p>
				</div>
				<div class="oauth-box">
					<strong style={{ color: "#fff" }}>2. In-Memory Streaming, Prefetching &amp; Seeding</strong>
					<p style={{ margin: "0.35rem 0 0 0" }}>
						Tracks stream over HTTP Range requests from memory while the next track is prefetched in the background (only the
						start of long mixes, until they play). Seeding back to the swarm is off by default and configurable above.
					</p>
				</div>
				<div class="oauth-box">
					<strong style={{ color: "#fff" }}>3. Your Devices over WebRTC</strong>
					<p style={{ margin: "0.35rem 0 0 0" }}>
						Phones and browsers signed in with the same GitHub account join a private signaling room on the server. Audio then
						streams from the desktop over an encrypted WebRTC DataChannel, directly or via Cloudflare TURN when no direct path
						exists. Only what is played (plus a short read-ahead) is transferred, so skipping a long mix costs almost nothing.
					</p>
				</div>
				<div class="oauth-box" style={{ marginBottom: 0 }}>
					<strong style={{ color: "#fff" }}>4. Cloud Catalog &amp; GitHub Sync</strong>
					<p style={{ margin: "0.35rem 0 0 0" }}>
						The web UI, release catalog, Radio Tuner filters, liked tracks and listening history live on the server and update
						instantly without a desktop update.
					</p>
				</div>
			</div>
		</div>
	);
}

export function EngineTab({ active }: { active: boolean }) {
	const mode = useApp((s) => s.mode);
	const subtitle =
		mode === "local"
			? "Live BitTorrent engine, remote devices and seeding on this desktop"
			: mode === "slave"
				? "Streaming from your desktop over WebRTC"
				: "Browser Demo Mode: no BitTorrent engine is connected";
	return (
		<section id="tabEngine" class={`tab-content${active ? " active" : ""}`}>
			<div class="page-header">
				<div>
					<h2 class="page-title">Engine</h2>
					<p class="page-subtitle">{subtitle}</p>
				</div>
				{mode === "local" && (
					<div class="engine-header-pills">
						<span class="telemetry-pill">
							<DownloadIcon width={12} height={12} /> Master
						</span>
						<span class="telemetry-pill">
							<UploadIcon width={12} height={12} /> {app.webrtcAvailable ? "WebRTC ready" : "WebRTC unavailable"}
						</span>
					</div>
				)}
			</div>
			<div class="engine-stack">
				{mode === "local" ? <MasterView /> : mode === "slave" ? <SlaveView /> : <DemoView />}
				<PwaInstallCard />
				<PairedEnginesCard />
				<SignalPathCard />
			</div>
		</section>
	);
}
