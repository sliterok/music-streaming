import { Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
	STATION_LIMITS,
	describeStation,
	formatEra,
	isOpenStation,
	stationFilterKey,
} from "../../shared/station-filter.ts";
import type { GenreGroup } from "../../shared/types.ts";
import { app } from "../app-controller.ts";
import { formatYearRange } from "../lib/format.ts";
import { canNarrow, decadeState, rankGenres } from "../lib/tuner.ts";
import { activeStation, type AppState } from "../state/app-state.ts";
import { useApp } from "./common.tsx";
import { BookmarkIcon, ShuffleSmallIcon } from "./icons.tsx";

const isPlayingStation = (st: AppState) => stationFilterKey(st.tuner) === stationFilterKey(activeStation(st.activeFilter));

let pickerSeq = 0;

function GenrePicker({
	placeholder,
	taken,
	onPick,
	label,
}: {
	placeholder: string;
	taken: readonly string[];
	onPick(genre: string): void;
	label: string;
}) {
	const counts = useApp((s) => s.genreCounts);
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	const [cursor, setCursor] = useState(0);
	const [listId] = useState(() => `genre-options-${++pickerSeq}`);
	const takenSet = useMemo(() => new Set(taken.map((g) => g.toLowerCase())), [taken]);
	const options = useMemo(() => rankGenres(counts, query, takenSet), [counts, query, takenSet]);
	const showList = open && options.length > 0;

	const pick = (genre: string) => {
		onPick(genre);
		setQuery("");
		setCursor(0);
	};

	return (
		<div class="genre-picker">
			<input
				type="text"
				value={query}
				placeholder={placeholder}
				aria-label={label}
				role="combobox"
				aria-expanded={showList}
				aria-controls={listId}
				aria-autocomplete="list"
				aria-activedescendant={showList ? `${listId}-${cursor}` : undefined}
				onInput={(e) => {
					setQuery(e.currentTarget.value);
					setCursor(0);
					setOpen(true);
				}}
				onFocus={() => setOpen(true)}
				onBlur={() => setOpen(false)}
				onKeyDown={(e) => {
					if (e.key === "ArrowDown") {
						e.preventDefault();
						setOpen(true);
						setCursor((c) => Math.min(c + 1, options.length - 1));
					} else if (e.key === "ArrowUp") {
						e.preventDefault();
						setCursor((c) => Math.max(c - 1, 0));
					} else if (e.key === "Enter") {
						e.preventDefault();
						const option = options[cursor];
						if (showList && option) pick(option.genre);
					} else if (e.key === "Escape") {
						setOpen(false);
					}
				}}
			/>
			{showList && (
				<ul class="genre-options" id={listId} role="listbox">
					{options.map((o, i) => (
						<li
							key={o.genre}
							id={`${listId}-${i}`}
							role="option"
							aria-selected={i === cursor}
							class={i === cursor ? "active" : ""}
							// Keep focus in the input so the list stays open for the next pick.
							onMouseDown={(e) => e.preventDefault()}
							onClick={() => pick(o.genre)}
						>
							<span>{o.genre}</span>
							<span class="genre-option-count">{o.count > 0 ? o.count.toLocaleString() : ""}</span>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function Pill({ label, exclude = false, onRemove }: { label: string; exclude?: boolean; onRemove(): void }) {
	return (
		<span class={`constructor-pill${exclude ? " exclude" : ""}`}>
			{exclude && <span aria-hidden="true">−</span>}
			{label}
			<button type="button" aria-label={`Remove ${label}`} onClick={onRemove}>
				✕
			</button>
		</span>
	);
}

// ==================== Presets ====================

function PresetBar() {
	const s = useApp((st) => ({
		presets: st.presets,
		presetId: st.tunerPresetId,
		tunerKey: stationFilterKey(st.tuner),
		playingKey: stationFilterKey(activeStation(st.activeFilter)),
		tunerSummary: describeStation(st.tuner),
		applying: st.tunerApplying,
	}));
	const [mode, setMode] = useState<null | "save" | "rename">(null);
	const [name, setName] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (mode) {
			inputRef.current?.focus();
			inputRef.current?.select();
		}
	}, [mode]);

	const loaded = s.presets.find((p) => p.id === s.presetId) ?? null;
	const edited = loaded !== null && stationFilterKey(loaded.filter) !== s.tunerKey;
	const typed = name.trim().toLowerCase();
	const clash = mode === "save" && typed ? s.presets.find((p) => p.name.toLowerCase() === typed) : undefined;

	const submit = async () => {
		const ok = mode === "rename" && loaded ? await app.renamePreset(loaded.id, name) : await app.savePreset(name);
		if (ok) setMode(null);
	};

	return (
		<div class="preset-bar surface-card">
			<div class="tuner-card-head">
				<span class="tuner-label">
					<BookmarkIcon width={14} height={14} />
					Saved stations
				</span>
				{mode === null && (
					<div class="preset-bar-actions push-right">
						{loaded && edited && (
							<button type="button" class="btn btn-xs" onClick={() => void app.updatePresetFromTuner(loaded.id)}>
								Update “{loaded.name}”
							</button>
						)}
						{loaded && (
							<>
								<button
									type="button"
									class="btn btn-xs btn-ghost"
									onClick={() => {
										setName(loaded.name);
										setMode("rename");
									}}
								>
									Rename
								</button>
								<button type="button" class="btn btn-xs btn-ghost" onClick={() => void app.deletePreset(loaded.id)}>
									Delete
								</button>
							</>
						)}
						<button
							type="button"
							class="btn btn-xs btn-primary"
							disabled={s.presets.length >= STATION_LIMITS.presets}
							onClick={() => {
								setName(s.tunerSummary.slice(0, STATION_LIMITS.presetName));
								setMode("save");
							}}
						>
							{loaded && !edited ? "Save a copy" : "Save as preset"}
						</button>
					</div>
				)}
			</div>
			{mode !== null && (
				<form
					class="preset-name-form"
					onSubmit={(e) => {
						e.preventDefault();
						void submit();
					}}
				>
					<input
						ref={inputRef}
						type="text"
						maxLength={STATION_LIMITS.presetName}
						value={name}
						placeholder="Name this station"
						aria-label="Preset name"
						onInput={(e) => setName(e.currentTarget.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") setMode(null);
						}}
					/>
					<button type="submit" class="btn btn-xs btn-primary" disabled={!typed}>
						{mode === "rename" ? "Rename" : clash ? "Replace" : "Save"}
					</button>
					<button type="button" class="btn btn-xs btn-ghost" onClick={() => setMode(null)}>
						Cancel
					</button>
					{clash && <span class="tuner-hint">Replaces the saved “{clash.name}”.</span>}
				</form>
			)}
			{s.presets.length === 0 ? (
				<p class="tuner-hint">Save stations you like, then switch between them here or from the station chip on Now Playing.</p>
			) : (
				<div class="preset-chips">
					{s.presets.map((p) => {
						const key = stationFilterKey(p.filter);
						const isLoaded = p.id === s.presetId;
						const isPlaying = key === s.playingKey;
						return (
							<div
								key={p.id}
								class={`preset-chip${isLoaded ? " loaded" : ""}${isPlaying ? " playing" : ""}`}
								title={describeStation(p.filter)}
							>
								<button type="button" class="preset-chip-main" aria-pressed={isLoaded} onClick={() => app.loadPresetIntoTuner(p.id)}>
									{isPlaying && <span class="live-dot" aria-label="Playing now" />}
									{p.name}
									{isLoaded && edited && <span class="preset-edited">edited</span>}
								</button>
								<button
									type="button"
									class="preset-chip-play"
									title={isPlaying ? "Playing now" : `Tune to “${p.name}”`}
									aria-label={`Tune to ${p.name}`}
									disabled={s.applying || isPlaying}
									onClick={() => void app.tuneToPreset(p.id)}
								>
									<svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true">
										<path d="M8 5v14l11-7z" />
									</svg>
								</button>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}

// ==================== Rules ====================

function EraCard() {
	const s = useApp((st) => ({ from: st.tuner.yearFrom, to: st.tuner.yearTo, decades: st.catalogDecades }));
	const era = formatEra(s.from, s.to);
	// Two-digit labels are ambiguous once the catalog spans a century.
	const longLabels = s.decades.length > 10;
	return (
		<div class="tuner-card surface-card">
			<div class="tuner-card-head">
				<span class="tuner-label">Era</span>
				<span class="tuner-card-value">{era || "Any year"}</span>
				{era && (
					<button type="button" class="btn btn-xs btn-ghost push-right" onClick={() => app.clearTunerYears()}>
						Clear
					</button>
				)}
			</div>
			<div class="pill-row" role="group" aria-label="Decades">
				{s.decades.map((d) => {
					const state = decadeState(d, s.from, s.to);
					return (
						<button
							key={d}
							type="button"
							class={`filter-pill decade-pill${state === "full" ? " active" : state === "partial" ? " partial" : ""}`}
							aria-pressed={state === "full"}
							title={`${d}s`}
							onClick={() => app.toggleTunerDecade(d)}
						>
							{longLabels ? `${d}s` : `’${String(d).slice(2)}s`}
						</button>
					);
				})}
			</div>
			<div class="year-range-row">
				<label class="tuner-mini-label" for="tunerYearFrom">
					From
				</label>
				<input
					id="tunerYearFrom"
					type="number"
					inputMode="numeric"
					placeholder="Any"
					min="1900"
					max="2100"
					value={s.from ?? ""}
					onChange={(e) => app.setTunerYear("from", e.currentTarget.value)}
				/>
				<label class="tuner-mini-label" for="tunerYearTo">
					to
				</label>
				<input
					id="tunerYearTo"
					type="number"
					inputMode="numeric"
					placeholder="Any"
					min="1900"
					max="2100"
					value={s.to ?? ""}
					onChange={(e) => app.setTunerYear("to", e.currentTarget.value)}
				/>
			</div>
		</div>
	);
}

function GenreGroupRow({ index, group }: { index: number; group: GenreGroup }) {
	return (
		<div class="genre-group">
			<div class="genre-group-head">
				<div class="segmented" role="group" aria-label={`Group ${index + 1} matches`}>
					<button
						type="button"
						class={group.operator === "OR" ? "active" : ""}
						aria-pressed={group.operator === "OR"}
						title="Releases with at least one of these genres"
						onClick={() => app.setTunerGroupOperator(index, "OR")}
					>
						Any of
					</button>
					<button
						type="button"
						class={group.operator === "AND" ? "active" : ""}
						aria-pressed={group.operator === "AND"}
						title="Only releases tagged with every one of these genres"
						onClick={() => app.setTunerGroupOperator(index, "AND")}
					>
						All of
					</button>
				</div>
				<button type="button" class="btn btn-xs btn-ghost" onClick={() => app.removeTunerGroup(index)}>
					Remove group
				</button>
			</div>
			<div class="group-pills">
				{group.genres.map((g) => (
					<Pill key={g} label={g} onRemove={() => app.removeTunerGenre(index, g)} />
				))}
				{group.genres.length < STATION_LIMITS.genresPerGroup && (
					<GenrePicker
						label={`Add a genre to group ${index + 1}`}
						placeholder={group.genres.length === 0 ? "Type a genre…" : "Add a genre…"}
						taken={group.genres}
						onPick={(g) => app.addTunerGenre(index, g)}
					/>
				)}
			</div>
		</div>
	);
}

function GenreCard() {
	const s = useApp((st) => ({ groups: st.tuner.groups, conjunction: st.tuner.conjunction, exclude: st.tuner.excludeGenres }));
	const other = s.conjunction === "AND" ? "OR" : "AND";
	return (
		<div class="tuner-card surface-card">
			<div class="tuner-card-head">
				<span class="tuner-label">Genres</span>
				{s.groups.length === 0 && <span class="tuner-card-value">All genres</span>}
				{s.groups.length > 0 && s.groups.length < STATION_LIMITS.groups && (
					<button
						type="button"
						class="btn btn-xs push-right"
						title="Groups combine: e.g. (Techno or House) and also (Minimal)"
						onClick={() => app.addTunerGroup()}
					>
						+ Group
					</button>
				)}
			</div>
			{s.groups.length === 0 ? (
				<GenrePicker
					label="Add a genre"
					placeholder="Type a genre to focus the station…"
					taken={s.exclude}
					onPick={(g) => app.addTunerGenre(0, g)}
				/>
			) : (
				s.groups.map((group, i) => (
					<Fragment key={i}>
						{i > 0 && (
							<div class="between-groups-divider">
								<button
									type="button"
									class="group-joiner"
									title={`Switch to ${other}: ${other === "AND" ? "releases must match every group" : "releases may match any group"}`}
									onClick={() => app.setTunerConjunction(other)}
								>
									{s.conjunction === "AND" ? "AND" : "OR"}
								</button>
							</div>
						)}
						<GenreGroupRow index={i} group={group} />
					</Fragment>
				))
			)}
			<div class="tuner-subsection">
				<span class="tuner-mini-label">Never play</span>
				<div class="group-pills">
					{s.exclude.map((g) => (
						<Pill key={g} label={g} exclude onRemove={() => app.removeTunerExclusion(g)} />
					))}
					{s.exclude.length < STATION_LIMITS.excludeGenres && (
						<GenrePicker
							label="Exclude a genre"
							placeholder="Exclude a genre…"
							taken={s.exclude}
							onPick={(g) => app.excludeTunerGenre(g)}
						/>
					)}
				</div>
			</div>
		</div>
	);
}

function TermField({
	label,
	hint,
	field,
	terms,
	placeholder,
}: {
	label: string;
	hint: string;
	field: "titleInclude" | "titleExclude";
	terms: string[];
	placeholder: string;
}) {
	const [draft, setDraft] = useState("");
	const inputId = `tuner-${field}`;
	const commit = () => {
		if (draft.trim()) app.addTunerTerms(field, draft);
		setDraft("");
	};
	return (
		<div class="tuner-subsection">
			<label class="tuner-mini-label" for={inputId}>
				{label}
			</label>
			<div class="group-pills">
				{terms.map((t) => (
					<Pill key={t} label={t} exclude={field === "titleExclude"} onRemove={() => app.removeTunerTerm(field, t)} />
				))}
				{terms.length < STATION_LIMITS.titleTerms && (
					<input
						id={inputId}
						type="text"
						class="term-input"
						value={draft}
						placeholder={placeholder}
						onInput={(e) => {
							const value = e.currentTarget.value;
							if (/[,;|]/.test(value)) {
								app.addTunerTerms(field, value);
								setDraft("");
							} else {
								setDraft(value);
							}
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								commit();
							} else if (e.key === "Backspace" && !draft && terms.length > 0) {
								app.removeTunerTerm(field, terms[terms.length - 1] as string);
							}
						}}
						onBlur={commit}
					/>
				)}
			</div>
			<p class="tuner-hint">{hint}</p>
		</div>
	);
}

function Toggle({ checked, onToggle, title, desc }: { checked: boolean; onToggle(): void; title: string; desc: string }) {
	return (
		<button type="button" role="switch" aria-checked={checked} class={`toggle-row${checked ? " on" : ""}`} onClick={onToggle}>
			<span class="toggle-switch" aria-hidden="true">
				<span />
			</span>
			<span class="toggle-text">
				<strong>{title}</strong>
				<span>{desc}</span>
			</span>
		</button>
	);
}

function RefineCard() {
	const s = useApp((st) => ({
		include: st.tuner.titleInclude,
		exclude: st.tuner.titleExclude,
		liked: st.tuner.likedOnly,
		unheard: st.tuner.unplayedOnly,
	}));
	return (
		<div class="tuner-card surface-card">
			<div class="tuner-card-head">
				<span class="tuner-label">Refine</span>
			</div>
			<TermField
				label="Title has any of"
				hint="Artist names work: release titles read “Artist - Album”. Enter or comma adds a word."
				field="titleInclude"
				terms={s.include}
				placeholder="Artist or word…"
			/>
			<TermField
				label="Skip titles with"
				hint="For example: live, remaster, OST, VA."
				field="titleExclude"
				terms={s.exclude}
				placeholder="live, remaster…"
			/>
			<div class="tuner-toggles">
				<Toggle
					checked={s.liked}
					onToggle={() => app.toggleTunerFlag("likedOnly")}
					title="Liked only"
					desc="Releases you liked, or that hold a track you liked"
				/>
				<Toggle
					checked={s.unheard}
					onToggle={() => app.toggleTunerFlag("unplayedOnly")}
					title="Not heard yet"
					desc="Skips releases in your history; replays start once everything has been heard"
				/>
			</div>
		</div>
	);
}

// ==================== Preview ====================

function TuneButton({ compact = false }: { compact?: boolean }) {
	const s = useApp((st) => ({
		count: st.tunerPreview?.count ?? null,
		loading: st.tunerPreviewLoading,
		applying: st.tunerApplying,
		playing: isPlayingStation(st),
	}));
	if (s.playing) return <span class="tuner-playing">{compact ? "Playing" : "This station is playing"}</span>;
	return (
		<button
			type="button"
			class={`btn btn-primary${compact ? " btn-sm" : ""}`}
			disabled={s.applying || s.count === 0}
			onClick={() => void app.applyTuner()}
		>
			{s.applying ? "Tuning…" : compact ? "Tune in" : "Tune Radio Station"}
		</button>
	);
}

function PreviewCard() {
	const s = useApp((st) => ({
		tuner: st.tuner,
		preview: st.tunerPreview,
		loading: st.tunerPreviewLoading,
		playing: isPlayingStation(st),
	}));
	const count = s.preview?.count ?? null;
	const narrowable = canNarrow(s.tuner);
	return (
		<aside class="tuner-preview surface-card" aria-label="Station preview">
			<div class="tuner-preview-head">
				<div>
					<div class="tuner-label">Matching releases</div>
					<div class={`tuner-count${count === 0 ? " empty" : ""}`} aria-live="polite">
						{count === null ? "—" : count.toLocaleString()}
						{s.loading && <span class="tuner-spinner" aria-label="Updating" />}
					</div>
				</div>
				<button
					type="button"
					class="btn btn-xs btn-ghost"
					title="Show other releases from this station"
					disabled={!count}
					onClick={() => void app.refreshTunerPreview()}
				>
					<ShuffleSmallIcon width={13} height={13} />
					Shuffle
				</button>
			</div>
			<div class="query-code">{isOpenStation(s.tuner) ? "Every active release" : describeStation(s.tuner)}</div>

			{count === 0 && (
				<p class="tuner-empty">Nothing matches yet. Widen the era, drop a genre or turn off a switch.</p>
			)}

			{s.preview && s.preview.topGenres.length > 0 && (
				<div class="tuner-subsection">
					<span class="tuner-mini-label">Common in this station</span>
					<div class="suggest-chips">
						{s.preview.topGenres.slice(0, 8).map((g) => (
							<span key={g.genre} class="suggest-chip">
								<button
									type="button"
									class="suggest-main"
									disabled={!narrowable}
									title={narrowable ? `Only releases that are also ${g.genre}` : "Groups joined by OR can't be narrowed further"}
									onClick={() => app.narrowTunerTo(g.genre)}
								>
									+ {g.genre}
									<span class="pill-count">{g.count.toLocaleString()}</span>
								</button>
								<button
									type="button"
									class="suggest-exclude"
									title={`Never play ${g.genre}`}
									aria-label={`Exclude ${g.genre}`}
									onClick={() => app.excludeTunerGenre(g.genre)}
								>
									−
								</button>
							</span>
						))}
					</div>
				</div>
			)}

			{s.preview && s.preview.sample.length > 0 && (
				<div class="tuner-sample">
					{s.preview.sample.map((r) => (
						<div key={r.id} class="sample-row">
							<button
								type="button"
								class="row-play-btn"
								title="Play this release now (the station stays as it is)"
								aria-label={`Play ${r.title}`}
								onClick={() => void app.playSpecificTrack(r.id, null)}
							>
								<svg viewBox="0 0 24 24" aria-hidden="true">
									<path d="M8 5v14l11-7z" />
								</svg>
							</button>
							<div class="media-info">
								<div class="media-title" title={r.title}>
									{r.title}
								</div>
								<div class="media-sub">{[formatYearRange(r.year_start, r.year_end, ""), r.genre].filter(Boolean).join(" · ")}</div>
							</div>
						</div>
					))}
				</div>
			)}

			<div class="tuner-apply">
				<TuneButton />
				{!s.playing && (
					<button type="button" class="btn btn-sm btn-ghost" onClick={() => app.revertTuner()}>
						Back to playing station
					</button>
				)}
			</div>
		</aside>
	);
}

/** Phones: count and tune button stay in reach while the rules scroll. */
function TunerSummaryBar() {
	const s = useApp((st) => ({ count: st.tunerPreview?.count ?? null, loading: st.tunerPreviewLoading }));
	return (
		<div class="tuner-summary-bar">
			<span class={`tuner-summary-count${s.count === 0 ? " empty" : ""}`}>
				{s.count === null ? "…" : `${s.count.toLocaleString()} ${s.count === 1 ? "release" : "releases"}`}
				{s.loading && <span class="tuner-spinner" />}
			</span>
			<TuneButton compact />
		</div>
	);
}

export function TunerTab({ active }: { active: boolean }) {
	return (
		<section id="tabConstructor" class={`tab-content${active ? " active" : ""}`}>
			<div class="page-header">
				<div>
					<h2 class="page-title">Radio Tuner</h2>
					<p class="page-subtitle">Shape what the radio plays. The preview follows every change; nothing changes until you tune in.</p>
				</div>
				<button type="button" class="btn btn-sm" onClick={() => app.resetTuner()}>
					Reset rules
				</button>
			</div>
			<TunerSummaryBar />
			<PresetBar />
			<div class="tuner-layout">
				<div class="tuner-rules">
					<GenreCard />
					<EraCard />
					<RefineCard />
				</div>
				<PreviewCard />
			</div>
		</section>
	);
}
