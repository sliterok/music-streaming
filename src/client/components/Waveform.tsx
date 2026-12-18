import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { app } from "../app-controller.ts";
import { isPhoneDevice } from "../lib/device.ts";
import { formatTime } from "../lib/format.ts";
import { ZOOM_THRESHOLD_SEC, getHeightsForTrack, resolveZoomWindow } from "../lib/waveform.ts";
import { store } from "../state/app-state.ts";
import { useApp } from "./common.tsx";

const BAR_PITCH = 3.5;

/**
 * SoundCloud-style dual-layer waveform. Bars are rendered once per track/size;
 * playback position, buffering and zoom scroll are applied imperatively so a
 * timeupdate never re-renders thousands of bars.
 */
export function Waveform() {
	const v = useApp((s) => ({
		seed: s.status?.filePath || s.status?.filename || s.status?.title || "",
		slotKey: s.status?.slotId ?? s.status?.filePath ?? s.status?.filename ?? "",
		duration: s.duration,
		demo: s.mode === "demo",
	}));
	const wrapRef = useRef<HTMLDivElement>(null);
	const trackRef = useRef<HTMLDivElement>(null);
	const baseRef = useRef<HTMLDivElement>(null);
	const progressRef = useRef<HTMLDivElement>(null);
	const playheadRef = useRef<HTMLDivElement>(null);
	const hoverLineRef = useRef<HTMLDivElement>(null);
	const hoverBadgeRef = useRef<HTMLDivElement>(null);

	const [width, setWidth] = useState(500);
	const [zoom, setZoom] = useState<number | null>(null);
	const zoomRef = useRef<number>(240);
	const bufferedBarsRef = useRef(0);
	const scrub = useRef({ active: false, moved: false, startX: 0, startTime: 0 });

	// Reset the zoom window whenever a new track starts.
	useEffect(() => setZoom(null), [v.slotKey]);

	useEffect(() => {
		const el = wrapRef.current;
		if (!el) return;
		const observer = new ResizeObserver(() => setWidth(el.getBoundingClientRect().width || el.clientWidth || 500));
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const duration = v.duration > 0 ? v.duration : 240;
	const zoomWindow = resolveZoomWindow(duration, zoom, isPhoneDevice());
	zoomRef.current = zoomWindow;
	const isZoomed = duration > ZOOM_THRESHOLD_SEC && zoomWindow < duration;
	const totalWidth = isZoomed ? Math.round(width * (duration / zoomWindow)) : width;
	const barCount = Math.max(60, Math.min(3000, Math.floor(totalWidth / BAR_PITCH)));

	const [baseBars, progressBars] = useMemo(() => {
		const heights = Array.from(getHeightsForTrack(v.seed, barCount), (h) => `${Math.round(5 + 52 * h)}px`);
		const render = () => heights.map((height, i) => <div key={i} class="waveform-bar" style={{ height }} />);
		return [render(), render()];
	}, [v.seed, barCount]);

	// Imperative per-frame updates driven straight from the store.
	useEffect(() => {
		bufferedBarsRef.current = -1;
		const apply = () => {
			const { currentTime, duration: dur, bufferedFrac } = store.get();
			const wrap = wrapRef.current;
			const track = trackRef.current;
			const progress = progressRef.current;
			const playhead = playheadRef.current;
			const base = baseRef.current;
			if (!wrap || !track || !progress || !playhead || !base) return;

			const playedPct = dur > 0 ? Math.min(100, (currentTime / dur) * 100) : 0;
			const containerWidth = wrap.getBoundingClientRect().width || 500;
			const zoomed = dur > ZOOM_THRESHOLD_SEC && zoomRef.current < dur;
			if (zoomed) {
				const fullWidth = Math.round(containerWidth * (dur / zoomRef.current));
				const offset = containerWidth / 2 - (currentTime / dur) * fullWidth;
				track.style.transform = `translateX(${offset}px)`;
				playhead.style.left = "50%";
				playhead.classList.add("centered");
			} else {
				track.style.transform = "none";
				playhead.style.left = `${playedPct}%`;
				playhead.classList.remove("centered");
			}
			progress.style.clipPath = `inset(0 calc(100% - ${playedPct}%) 0 0)`;

			const children = base.children;
			const total = children.length;
			const target = total > 0 ? Math.min(total, Math.floor(bufferedFrac * total) + (bufferedFrac > 0 ? 1 : 0)) : 0;
			const previous = bufferedBarsRef.current;
			if (previous < 0) {
				for (let i = 0; i < total; i++) children[i]?.classList.toggle("buffered", i < target);
			} else if (target !== previous) {
				const from = Math.min(previous, target);
				const to = Math.max(previous, target);
				for (let i = from; i < to; i++) children[i]?.classList.toggle("buffered", i < target);
			}
			bufferedBarsRef.current = target;
		};
		apply();
		return store.subscribe(apply);
	}, [baseBars, totalWidth]);

	const timeAt = (clientX: number): number | null => {
		const wrap = wrapRef.current;
		const dur = app.audio.duration;
		if (!wrap || !dur) return null;
		const rect = wrap.getBoundingClientRect();
		const width = rect.width || 500;
		const x = Math.max(0, Math.min(width, clientX - rect.left));
		const zoomed = dur > ZOOM_THRESHOLD_SEC && zoomRef.current < dur;
		if (zoomed) {
			const offset = x - width / 2;
			return Math.max(0, Math.min(dur, (app.audio.el.currentTime || 0) + offset * (zoomRef.current / width)));
		}
		return (x / width) * dur;
	};

	// Scrubbing (mouse + touch): drag moves the playhead; zoomed mixes drag the track.
	useEffect(() => {
		const move = (clientX: number) => {
			const state = scrub.current;
			const wrap = wrapRef.current;
			const dur = app.audio.duration;
			if (!state.active || !wrap || !dur) return;
			const delta = clientX - state.startX;
			if (Math.abs(delta) > 3) state.moved = true;
			const rect = wrap.getBoundingClientRect();
			const width = rect.width || 500;
			const zoomed = dur > ZOOM_THRESHOLD_SEC && zoomRef.current < dur;
			if (zoomed) app.seekTo(state.startTime - delta * (zoomRef.current / width));
			else app.seekTo((Math.max(0, Math.min(width, clientX - rect.left)) / width) * dur);
		};
		const end = () => {
			if (!scrub.current.active) return;
			scrub.current.active = false;
			app.commitSeek();
		};
		const onMouseMove = (e: MouseEvent) => move(e.clientX);
		const onTouchMove = (e: TouchEvent) => {
			const touch = e.touches[0];
			if (scrub.current.active && e.touches.length === 1 && touch) move(touch.clientX);
		};
		const onTouchCancel = () => {
			scrub.current.active = false;
		};
		window.addEventListener("mousemove", onMouseMove);
		window.addEventListener("mouseup", end);
		window.addEventListener("touchmove", onTouchMove, { passive: true });
		window.addEventListener("touchend", end);
		window.addEventListener("touchcancel", onTouchCancel);
		return () => {
			window.removeEventListener("mousemove", onMouseMove);
			window.removeEventListener("mouseup", end);
			window.removeEventListener("touchmove", onTouchMove);
			window.removeEventListener("touchend", end);
			window.removeEventListener("touchcancel", onTouchCancel);
		};
	}, []);

	// Wheel zoom for long mixes (needs a non-passive listener).
	useEffect(() => {
		const el = wrapRef.current;
		if (!el) return;
		const onWheel = (e: WheelEvent) => {
			const dur = app.audio.duration;
			if (!dur || dur <= ZOOM_THRESHOLD_SEC || isPhoneDevice()) return;
			e.preventDefault();
			const current = zoomRef.current || dur;
			const step = Math.max(20, current * 0.15);
			setZoom(e.deltaY < 0 ? Math.max(ZOOM_THRESHOLD_SEC, current - step) : Math.min(dur, current + step));
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, []);

	const beginScrub = (clientX: number) => {
		if (!app.audio.duration) return;
		scrub.current = { active: true, moved: false, startX: clientX, startTime: app.audio.el.currentTime || 0 };
	};

	return (
		<div class="waveform-section">
			<div
				class="waveform-bars-wrap"
				ref={wrapRef}
				title="Click or drag to seek (scroll to zoom mixes > 5 min)"
				onMouseDown={(e) => {
					if (e.button === 0) beginScrub(e.clientX);
				}}
				onTouchStart={(e) => {
					const touch = e.touches[0];
					if (e.touches.length === 1 && touch) beginScrub(touch.clientX);
				}}
				onClick={(e) => {
					if (v.demo) {
						app.openDesktopPrompt();
						return;
					}
					if (scrub.current.moved) return;
					const time = timeAt(e.clientX);
					if (time !== null) app.seekTo(time, true);
				}}
				onMouseMove={(e) => {
					const wrap = wrapRef.current;
					const line = hoverLineRef.current;
					const badge = hoverBadgeRef.current;
					if (!wrap || !line || !badge) return;
					const rect = wrap.getBoundingClientRect();
					const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
					line.style.left = `${x}px`;
					badge.style.left = `${Math.max(28, Math.min(rect.width - 28, x))}px`;
					const time = timeAt(e.clientX);
					badge.textContent = time === null ? "00:00" : formatTime(time);
				}}
			>
				<div class="waveform-track" ref={trackRef} style={{ width: `${totalWidth}px` }}>
					<div class="waveform-layer base" ref={baseRef} style={{ width: `${totalWidth}px` }}>
						{baseBars}
					</div>
					<div class="waveform-layer progress" ref={progressRef} style={{ width: `${totalWidth}px` }}>
						{progressBars}
					</div>
				</div>
				<div class="waveform-playhead" ref={playheadRef} />
				<div class="waveform-hover-line" ref={hoverLineRef} />
				<div class="waveform-hover-badge" ref={hoverBadgeRef}>
					00:00
				</div>
			</div>
			<WaveformTime />
		</div>
	);
}

function WaveformTime() {
	const t = useApp((s) => ({
		current: formatTime(s.currentTime),
		duration: s.duration > 0 ? formatTime(s.duration) : "--:--",
		buffered: Math.round(s.bufferedFrac * 100),
	}));
	return (
		<div class="waveform-time">
			<span>{t.current}</span>
			<span>Buffered: {t.buffered}%</span>
			<span>{t.duration}</span>
		</div>
	);
}
