import { HistoryTab, FavoritesTab, LibraryTab } from "./Collections.tsx";
import { MiniDock, MobileNav, MobileTopbar, Sidebar } from "./Chrome.tsx";
import { useApp } from "./common.tsx";
import { EngineTab } from "./EngineTab.tsx";
import { AuthModal, ConfirmModal, DesktopPromptModal, PairEngineModal, Toasts } from "./Modals.tsx";
import { NowPlayingTab } from "./NowPlaying.tsx";
import { TunerTab } from "./Tuner.tsx";

export function App() {
	const activeTab = useApp((s) => s.activeTab);
	const showDock = activeTab !== "tabPlayer";
	return (
		<>
			<div class="app-shell">
				<Sidebar />
				<main class="main-area">
					<MobileTopbar />
					<div class={`views-scroll${showDock ? " with-dock" : ""}`}>
						<NowPlayingTab active={activeTab === "tabPlayer"} />
						<HistoryTab active={activeTab === "tabHistory"} />
						<FavoritesTab active={activeTab === "tabFavorites"} />
						<LibraryTab active={activeTab === "tabReleases"} />
						<TunerTab active={activeTab === "tabConstructor"} />
						<EngineTab active={activeTab === "tabEngine"} />
					</div>
					<MiniDock visible={showDock} />
					<MobileNav />
				</main>
			</div>
			<AuthModal />
			<PairEngineModal />
			<DesktopPromptModal />
			<ConfirmModal />
			<Toasts />
		</>
	);
}
