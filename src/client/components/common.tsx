import type { ComponentChildren, CSSProperties } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { app } from "../app-controller.ts";
import { store, type AppState, type SwarmState } from "../state/app-state.ts";
import { useSelector } from "../state/store.ts";

export function useApp<S>(selector: (state: AppState) => S): S {
	return useSelector(store, selector);
}

export function dotClass(swarm: SwarmState): string {
	return swarm === "live" ? "status-dot" : swarm === "danger" ? "status-dot danger" : "status-dot buffering";
}

/**
 * A link the desktop WebView hands to the OS (system browser, torrent client).
 * Regular browsers follow it normally.
 */
export function ExternalLink({
	href,
	newTab = true,
	children,
	class: className,
	title,
	style,
	"aria-label": ariaLabel,
}: {
	href: string;
	newTab?: boolean;
	children?: ComponentChildren;
	class?: string;
	title?: string;
	style?: CSSProperties;
	"aria-label"?: string;
}) {
	return (
		<a
			class={className}
			title={title}
			style={style}
			aria-label={ariaLabel}
			href={href}
			target={newTab ? "_blank" : undefined}
			rel="noopener noreferrer"
			onClick={(e) => {
				app.openExternal(href, e);
			}}
		>
			{children}
		</a>
	);
}

/** Flashes a "copied" state for a moment after a successful copy. */
export function useCopiedFlash(durationMs = 1600): [boolean, () => void] {
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (timer.current) clearTimeout(timer.current);
	}, []);
	const flash = () => {
		setCopied(true);
		if (timer.current) clearTimeout(timer.current);
		timer.current = setTimeout(() => setCopied(false), durationMs);
	};
	return [copied, flash];
}

/** Calls `onNearEnd` when a scroll container is within 60px of its bottom. */
export function onScrollNearEnd(onNearEnd: () => void) {
	return (e: { currentTarget: HTMLElement }) => {
		const el = e.currentTarget;
		if (el.scrollTop + el.clientHeight >= el.scrollHeight - 60) onNearEnd();
	};
}
