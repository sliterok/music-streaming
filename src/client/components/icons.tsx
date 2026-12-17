import type { ComponentChildren, SVGAttributes } from "preact";

type SvgProps = Omit<SVGAttributes<SVGSVGElement>, "children"> & { children?: ComponentChildren };

/** Stroke icon on a 24×24 grid, matching the original inline SVG markup. */
function Stroke({ children, ...rest }: SvgProps) {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" {...rest}>
			{children}
		</svg>
	);
}

const HEART_PATH =
	"M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z";

export function BrandIcon({ size = 18, outerRing = true }: { size?: number; outerRing?: boolean }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="2.4"
			stroke-linecap="round"
			stroke-linejoin="round"
		>
			<circle cx="12" cy="12" r="2" />
			<path d="M16.24 7.76a6 6 0 0 1 0 8.49m-8.48-.01a6 6 0 0 1 0-8.49" />
			{outerRing && <path d="M19.07 4.93a10 10 0 0 1 0 14.14m-14.14 0a10 10 0 0 1 0-14.14" />}
		</svg>
	);
}

export const PlayCircleIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<circle cx="12" cy="12" r="10" />
		<polygon points="10 8 16 12 10 16 10 8" />
	</Stroke>
);

export const SlidersIcon = ({ withHandles = true, ...p }: SvgProps & { withHandles?: boolean }) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<line x1="4" y1="21" x2="4" y2="14" />
		<line x1="4" y1="10" x2="4" y2="3" />
		<line x1="12" y1="21" x2="12" y2="12" />
		<line x1="12" y1="8" x2="12" y2="3" />
		<line x1="20" y1="21" x2="20" y2="16" />
		<line x1="20" y1="12" x2="20" y2="3" />
		{withHandles && (
			<>
				<line x1="1" y1="14" x2="7" y2="14" />
				<line x1="9" y1="8" x2="15" y2="8" />
				<line x1="17" y1="16" x2="23" y2="16" />
			</>
		)}
	</Stroke>
);

export const HeartIcon = ({ filled = false, ...p }: SvgProps & { filled?: boolean }) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" fill={filled ? "currentColor" : "none"} {...p}>
		<path d={HEART_PATH} />
	</Stroke>
);

export const ClockIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<circle cx="12" cy="12" r="10" />
		<polyline points="12 6 12 12 16 14" />
	</Stroke>
);

export const DatabaseIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<ellipse cx="12" cy="5" rx="9" ry="3" />
		<path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
		<path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
	</Stroke>
);

export const EngineIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<rect x="2" y="3" width="20" height="7" rx="2" />
		<rect x="2" y="14" width="20" height="7" rx="2" />
		<line x1="6" y1="6.5" x2="6.01" y2="6.5" />
		<line x1="6" y1="17.5" x2="6.01" y2="17.5" />
		<line x1="11" y1="6.5" x2="18" y2="6.5" />
		<line x1="11" y1="17.5" x2="18" y2="17.5" />
	</Stroke>
);

export const FilterIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
	</Stroke>
);

export const InfoIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<circle cx="12" cy="12" r="10" />
		<line x1="12" y1="16" x2="12" y2="12" />
		<line x1="12" y1="8" x2="12.01" y2="8" />
	</Stroke>
);

export const DownloadIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
		<polyline points="7 10 12 15 17 10" />
		<line x1="12" y1="15" x2="12" y2="3" />
	</Stroke>
);

export const UploadIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
		<polyline points="17 8 12 3 7 8" />
		<line x1="12" y1="3" x2="12" y2="15" />
	</Stroke>
);

export const BoltIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
	</Stroke>
);

export const ShuffleIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<polyline points="16 3 21 3 21 8" />
		<line x1="4" y1="20" x2="21" y2="3" />
		<polyline points="21 16 21 21 16 21" />
		<line x1="15" y1="15" x2="21" y2="21" />
		<line x1="4" y1="4" x2="9" y2="9" />
	</Stroke>
);

export const LoopIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<polyline points="17 1 21 5 17 9" />
		<path d="M3 11V9a4 4 0 0 1 4-4h14" />
		<polyline points="7 23 3 19 7 15" />
		<path d="M21 13v2a4 4 0 0 1-4 4H3" />
	</Stroke>
);

/** Filled transport glyphs (styled by `.skip-btn svg` / `.play-fab svg`). */
export const PrevGlyph = (p: SvgProps) => (
	<svg viewBox="0 0 24 24" {...p}>
		<path d="M6 6h2v12H6zm3.5 6l8.5 6V6z" />
	</svg>
);
export const NextGlyph = (p: SvgProps) => (
	<svg viewBox="0 0 24 24" {...p}>
		<path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" />
	</svg>
);
export const PlayPauseGlyph = ({ playing, ...p }: SvgProps & { playing: boolean }) => (
	<svg viewBox="0 0 24 24" {...p}>
		<path d={playing ? "M6 5h4v14H6zm8 0h4v14h-4z" : "M8 5v14l11-7z"} />
	</svg>
);

export const VolumeIcon = ({ volume, ...p }: SvgProps & { volume: number }) => (
	<Stroke {...p}>
		<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
		{volume === 0 ? (
			<>
				<line x1="23" y1="9" x2="17" y2="15" />
				<line x1="17" y1="9" x2="23" y2="15" />
			</>
		) : (
			<>
				<path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
				{volume >= 0.5 && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
			</>
		)}
	</Stroke>
);

export const DiscIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<circle cx="12" cy="12" r="10" />
		<circle cx="12" cy="12" r="3" />
	</Stroke>
);

/** A record with a forward chevron: "skip to another release". */
export const NextReleaseIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<circle cx="9" cy="12" r="7" />
		<circle cx="9" cy="12" r="1.6" />
		<path d="M18 7l4 5-4 5" />
	</Stroke>
);

export const BookmarkIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
	</Stroke>
);

export const ShuffleSmallIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<polyline points="16 3 21 3 21 8" />
		<line x1="4" y1="20" x2="21" y2="3" />
		<polyline points="21 16 21 21 16 21" />
		<line x1="15" y1="15" x2="21" y2="21" />
		<line x1="4" y1="4" x2="9" y2="9" />
	</Stroke>
);

export const BanIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<circle cx="12" cy="12" r="10" />
		<line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
	</Stroke>
);

export const MagnetIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<path d="M6 15V4h4v11a2 2 0 0 0 4 0V4h4v11a6 6 0 0 1-12 0z" />
	</Stroke>
);

export const ExternalIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
		<polyline points="15 3 21 3 21 9" />
		<line x1="10" y1="14" x2="21" y2="3" />
	</Stroke>
);

export const CopyIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
		<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
	</Stroke>
);

export const CheckIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<polyline points="20 6 9 17 4 12" />
	</Stroke>
);

export const FolderIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
	</Stroke>
);

export const ChevronIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<polyline points="6 9 12 15 18 9" />
	</Stroke>
);

export const RefreshIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<polyline points="23 4 23 10 17 10" />
		<path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
	</Stroke>
);

export const SearchIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<circle cx="11" cy="11" r="8" />
		<line x1="21" y1="21" x2="16.65" y2="16.65" />
	</Stroke>
);

export const ListIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<line x1="8" y1="6" x2="21" y2="6" />
		<line x1="8" y1="12" x2="21" y2="12" />
		<line x1="8" y1="18" x2="21" y2="18" />
		<line x1="3" y1="6" x2="3.01" y2="6" />
		<line x1="3" y1="12" x2="3.01" y2="12" />
		<line x1="3" y1="18" x2="3.01" y2="18" />
	</Stroke>
);

export const UnbanIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<circle cx="12" cy="12" r="10" />
		<polyline points="9 11 12 14 22 4" />
	</Stroke>
);

export const UserIcon = (p: SvgProps) => (
	<Stroke {...p}>
		<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
		<circle cx="12" cy="7" r="4" />
	</Stroke>
);

export const DeviceIcon = (p: SvgProps) => (
	<Stroke stroke-linecap="round" stroke-linejoin="round" {...p}>
		<rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
		<line x1="12" y1="18" x2="12.01" y2="18" />
	</Stroke>
);

export const PlayGlyphSmall = ({ size = 13 }: { size?: number }) => (
	<svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor">
		<path d="M8 5v14l11-7z" />
	</svg>
);
