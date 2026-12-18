import { useEffect, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { app } from "../app-controller.ts";
import { isGitHubUser } from "../state/app-state.ts";
import { ExternalLink, useApp } from "./common.tsx";
import { DownloadIcon } from "./icons.tsx";

function Modal({
	open,
	onClose,
	maxWidth,
	children,
}: {
	open: boolean;
	onClose: () => void;
	maxWidth?: string;
	children: ComponentChildren;
}) {
	return (
		<div
			class={`modal-backdrop${open ? " open" : ""}`}
			onClick={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
		>
			<div class="modal-card" style={maxWidth ? { maxWidth } : undefined}>
				{children}
			</div>
		</div>
	);
}

function ModalHeader({ title, onClose }: { title: ComponentChildren; onClose: () => void }) {
	return (
		<div class="modal-header">
			<h3 class="modal-title">{title}</h3>
			<button type="button" class="btn btn-icon-sm btn-ghost" onClick={onClose}>
				✕
			</button>
		</div>
	);
}

export function DesktopPromptModal() {
	const s = useApp((st) => ({ open: st.desktopPromptOpen, url: st.releaseDownloadUrl, signedIn: isGitHubUser(st.user) }));
	const close = () => app.closeDesktopPrompt();
	return (
		<Modal open={s.open} onClose={close} maxWidth="480px">
			<ModalHeader
				title={
					<>
						<DownloadIcon width={18} height={18} stroke="var(--accent)" />
						Get Torrent Radio Desktop
					</>
				}
				onClose={close}
			/>
			<div style={{ fontSize: "0.86rem", color: "var(--text-secondary)", lineHeight: 1.55 }}>
				<p style={{ margin: "0 0 0.75rem 0" }}>
					You are viewing <strong style={{ color: "#fff" }}>Browser Demo Mode</strong>. Catalog browsing, Radio Tuner rules, and
					GitHub account sync work right here in your browser, while P2P BitTorrent audio playback runs on your machine via the
					desktop app.{" "}
					{s.signedIn
						? "Keep the desktop app running with this GitHub account and this page streams from it automatically."
						: "Sign in with the same GitHub account here to stream from your desktop to this browser or your phone."}
				</p>
				<div class="platform-grid">
					<div class="platform-card">
						<strong>Windows</strong>
						<span>setup.exe · portable.zip</span>
					</div>
					<div class="platform-card">
						<strong>Linux</strong>
						<span>AppImage · .deb · .rpm</span>
					</div>
					<div class="platform-card">
						<strong>macOS</strong>
						<span>.dmg (arm64 &amp; x64)</span>
					</div>
				</div>
				<p style={{ margin: "0.5rem 0 0 0", fontSize: "0.78rem", color: "var(--text-muted)" }}>
					100% open-source · CI-built binaries · Runs from the system tray; Quit stops the P2P engine.
				</p>
			</div>
			<div style={{ display: "flex", justifyContent: "flex-end", gap: "0.55rem", marginTop: "1.2rem" }}>
				<button type="button" class="btn btn-sm" onClick={close}>
					Continue Browsing Demo
				</button>
				<ExternalLink href={s.url} class="btn btn-sm btn-primary">
					Download Latest Release
				</ExternalLink>
			</div>
		</Modal>
	);
}

function SignedInBody() {
	const user = useApp((s) => s.user);
	if (!user) return null;
	return (
		<>
			<div class="oauth-box" style={{ display: "flex", gap: "0.9rem", alignItems: "center" }}>
				<div class="avatar-circle" style={{ width: "50px", height: "50px" }}>
					{user.avatar_url ? <img src={user.avatar_url} alt="" /> : "GH"}
				</div>
				<div>
					<div style={{ fontSize: "1rem", fontWeight: 700, color: "#fff" }}>{user.display_name}</div>
					<div style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>{user.email || ""}</div>
					<div style={{ fontSize: "0.74rem", color: "var(--accent)", marginTop: "0.2rem", fontFamily: "var(--font-mono)" }}>
						GitHub OAuth · ID {user.oauth_id}
					</div>
				</div>
			</div>
			<p style={{ fontSize: "0.84rem", color: "var(--text-secondary)", margin: "0 0 1rem 0", lineHeight: 1.5 }}>
				Your liked songs, liked releases, listening history, and Radio Tuner presets automatically stay in sync across devices.
				Phones and browsers signed in with this account can also stream from your desktop app.
			</p>
			<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
				<button type="button" class="btn btn-sm btn-danger" onClick={() => void app.logout()}>
					Sign Out
				</button>
				<button type="button" class="btn btn-sm btn-primary" onClick={() => app.closeAuthModal()}>
					Done
				</button>
			</div>
		</>
	);
}

function OAuthSetup() {
	const config = useApp((s) => s.authConfig);
	const [clientId, setClientId] = useState("");
	const [clientSecret, setClientSecret] = useState("");
	if (!config?.setupAllowed) return null;
	return (
		<details
			style={{
				background: "rgba(9,9,14,0.5)",
				border: "1px solid var(--border-subtle)",
				borderRadius: "var(--radius-sm)",
				padding: "0.75rem",
			}}
		>
			<summary style={{ cursor: "pointer", fontSize: "0.8rem", color: "var(--accent)", fontWeight: 600 }}>
				GitHub OAuth App Configuration ({config.isConfigured ? "Configured" : "Needs Setup"})
			</summary>
			<div style={{ marginTop: "0.75rem", fontSize: "0.78rem", color: "var(--text-secondary)" }}>
				<ol style={{ paddingLeft: "1.15rem", margin: "0 0 0.7rem 0", lineHeight: 1.5 }}>
					<li>Open GitHub → Settings → Developer settings → OAuth Apps.</li>
					<li>
						Set Authorization callback URL to <code>{config.redirectUri}</code>
					</li>
				</ol>
				<div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
					<input type="text" placeholder="GitHub Client ID" value={clientId} onInput={(e) => setClientId(e.currentTarget.value.trim())} />
					<input
						type="password"
						placeholder="GitHub Client Secret"
						value={clientSecret}
						onInput={(e) => setClientSecret(e.currentTarget.value.trim())}
					/>
					<button type="button" class="btn btn-sm btn-primary" onClick={() => void app.saveOAuthConfig(clientId, clientSecret)}>
						Save Credentials
					</button>
				</div>
			</div>
		</details>
	);
}

function GuestBody() {
	const s = useApp((st) => ({ config: st.authConfig, flow: st.authFlow, embedded: st.embedded, appConfig: st.config }));
	const [devBusy, setDevBusy] = useState(false);
	const redirectUri = s.config?.redirectUri ?? `${window.location.origin}/auth`;
	const devLoginEnabled = s.config?.devLoginEnabled ?? s.appConfig?.devLoginEnabled ?? false;
	const waiting = s.flow.kind === "waiting-browser" ? s.flow : null;

	return (
		<>
			<p style={{ marginTop: 0, color: "var(--text-secondary)", fontSize: "0.85rem", lineHeight: 1.5 }}>
				Sign in with <strong style={{ color: "#fff" }}>GitHub</strong> to synchronize your liked tracks, releases, history, and
				tuner rules across devices, and to stream from your desktop to your phone.
			</p>
			<div class="oauth-box" style={{ textAlign: "center", padding: "1.15rem" }}>
				{waiting ? (
					<>
						<div style={{ fontSize: "0.88rem", color: "#fff", fontWeight: 600 }}>Finish signing in with GitHub in your browser…</div>
						<div style={{ fontSize: "0.78rem", color: "var(--text-muted)", margin: "0.5rem 0 0.8rem" }}>
							{waiting.opened
								? "This window updates automatically once GitHub sends you back."
								: "Your browser didn't open automatically. Open the sign-in page below."}
						</div>
						<div style={{ display: "flex", gap: "0.5rem", justifyContent: "center", flexWrap: "wrap" }}>
							<ExternalLink href={waiting.url} class="btn btn-sm">
								Open sign-in page
							</ExternalLink>
							<button type="button" class="btn btn-sm btn-ghost" onClick={() => app.cancelDesktopSignIn()}>
								Cancel
							</button>
						</div>
					</>
				) : (
					<>
						<button
							type="button"
							class="btn btn-primary"
							style={{ background: "#238636", borderColor: "#2ea043", color: "#fff", padding: "0.6rem 1.35rem" }}
							disabled={s.flow.kind === "starting"}
							onClick={() => void app.signInWithGitHub()}
						>
							{s.flow.kind === "starting" ? "Opening browser..." : "Continue with GitHub"}
						</button>
						<div style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginTop: "0.65rem", fontFamily: "var(--font-mono)" }}>
							{s.embedded ? "Opens in your system browser" : `Callback: ${redirectUri}`}
						</div>
					</>
				)}
			</div>

			{devLoginEnabled && (
				<div class="oauth-box">
					<div style={{ fontSize: "0.82rem", fontWeight: 600, color: "#fff", marginBottom: "0.3rem" }}>Instant Demo Sign-In</div>
					<p style={{ fontSize: "0.78rem", color: "var(--text-muted)", margin: "0 0 0.65rem 0" }}>
						Test multi-device sync immediately with a local demo GitHub profile:
					</p>
					<button
						type="button"
						class="btn btn-sm"
						disabled={devBusy}
						onClick={async () => {
							setDevBusy(true);
							await app.devLogin();
							setDevBusy(false);
						}}
					>
						{devBusy ? "Signing in..." : "Sign In as @octocat"}
					</button>
				</div>
			)}

			<OAuthSetup />
		</>
	);
}

export function AuthModal() {
	const s = useApp((st) => ({ open: st.authModalOpen, signedIn: isGitHubUser(st.user) }));
	const close = () => app.closeAuthModal();
	return (
		<Modal open={s.open} onClose={close}>
			<ModalHeader title="Account & Multi-Device Sync" onClose={close} />
			<div>{s.signedIn ? <SignedInBody /> : <GuestBody />}</div>
		</Modal>
	);
}

export function PairEngineModal() {
	const s = useApp((st) => ({ modal: st.pairModal, user: st.user }));
	const modal = s.modal;
	const signedIn = isGitHubUser(s.user);
	const [name, setName] = useState("");

	useEffect(() => {
		if (modal?.deviceName) setName(modal.deviceName);
	}, [modal?.code, modal?.deviceName]);

	const close = () => app.closePairModal();
	return (
		<Modal open={Boolean(modal)} onClose={close} maxWidth="440px">
			<ModalHeader title="Link Headless Engine" onClose={close} />
			{!modal ? null : modal.status === "loading" ? (
				<p style={{ fontSize: "0.86rem", color: "var(--text-secondary)", margin: "0 0 1rem 0" }}>
					Checking pairing request <code>{modal.code}</code>…
				</p>
			) : modal.status === "approved" ? (
				<>
					<p style={{ fontSize: "0.86rem", color: "var(--text-secondary)", margin: "0 0 1rem 0", lineHeight: 1.55 }}>
						<strong style={{ color: "#fff" }}>{modal.deviceName}</strong> is now linked to your account. It will connect
						automatically and stream to your phone or browser whenever it is running.
					</p>
					<div style={{ display: "flex", justifyContent: "flex-end" }}>
						<button type="button" class="btn btn-sm btn-primary" onClick={close}>
							Done
						</button>
					</div>
				</>
			) : modal.status === "pending" ? (
				<>
					<p style={{ fontSize: "0.86rem", color: "var(--text-secondary)", margin: "0 0 0.85rem 0", lineHeight: 1.55 }}>
						Approve this headless engine to stream BitTorrent audio for your account over WebRTC.
					</p>
					<div class="oauth-box" style={{ marginBottom: "0.9rem" }}>
						<div style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginBottom: "0.25rem" }}>Pairing code</div>
						<div style={{ fontFamily: "var(--font-mono)", fontSize: "1.1rem", fontWeight: 700, color: "#fff", letterSpacing: "0.08em" }}>
							{modal.code}
						</div>
					</div>
					{signedIn ? (
						<>
							<label style={{ display: "block", fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
								Engine name
							</label>
							<input
								type="text"
								value={name}
								maxLength={80}
								placeholder="Home Linux Box"
								onInput={(e) => setName(e.currentTarget.value)}
								style={{ width: "100%", marginBottom: "0.85rem" }}
							/>
							{modal.error && (
								<p style={{ fontSize: "0.8rem", color: "var(--danger, #f87171)", margin: "0 0 0.75rem 0" }}>{modal.error}</p>
							)}
							<div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
								<button type="button" class="btn btn-sm" disabled={modal.busy} onClick={() => void app.denyPairing()}>
									Decline
								</button>
								<button
									type="button"
									class="btn btn-sm btn-primary"
									disabled={modal.busy}
									onClick={() => void app.approvePairing(name)}
								>
									{modal.busy ? "Linking..." : "Link Engine"}
								</button>
							</div>
						</>
					) : (
						<>
							<p style={{ fontSize: "0.84rem", color: "var(--text-secondary)", margin: "0 0 0.9rem 0" }}>
								Sign in with GitHub first to link this engine to your account.
							</p>
							<div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
								<button type="button" class="btn btn-sm" onClick={close}>
									Cancel
								</button>
								<button type="button" class="btn btn-sm btn-primary" onClick={() => void app.openAuthModal()}>
									Sign in with GitHub
								</button>
							</div>
						</>
					)}
				</>
			) : (
				<>
					<p style={{ fontSize: "0.86rem", color: "var(--text-secondary)", margin: "0 0 1rem 0", lineHeight: 1.55 }}>
						{modal.error || "This pairing link has expired or was already used. Run the CLI with --pair again to get a new link."}
					</p>
					<div style={{ display: "flex", justifyContent: "flex-end" }}>
						<button type="button" class="btn btn-sm" onClick={close}>
							Close
						</button>
					</div>
				</>
			)}
		</Modal>
	);
}

export function ConfirmModal() {
	const confirm = useApp((s) => s.confirm);
	const resolve = (ok: boolean) => confirm?.resolve(ok);
	return (
		<Modal open={Boolean(confirm)} onClose={() => resolve(false)} maxWidth="400px">
			<div class="modal-header" style={{ marginBottom: "0.5rem" }}>
				<h3 class="modal-title">{confirm?.title ?? "Confirm Action"}</h3>
			</div>
			<p style={{ fontSize: "0.88rem", color: "var(--text-secondary)", margin: "0 0 1.25rem 0", lineHeight: 1.5 }}>{confirm?.message}</p>
			<div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
				<button type="button" class="btn btn-sm" onClick={() => resolve(false)}>
					Cancel
				</button>
				<button type="button" class={`btn btn-sm ${confirm?.danger === false ? "btn-primary" : "btn-danger"}`} onClick={() => resolve(true)}>
					{confirm?.confirmLabel ?? "Confirm"}
				</button>
			</div>
		</Modal>
	);
}

export function Toasts() {
	const toasts = useApp((s) => s.toasts);
	return (
		<div class="toast-stack">
			{toasts.map((t) => (
				<div
					key={t.id}
					class={`toast ${t.type}`}
					style={t.leaving ? { opacity: 0, transform: "translateY(-6px)", transition: "all 0.2s ease" } : undefined}
				>
					{t.message}
				</div>
			))}
		</div>
	);
}
