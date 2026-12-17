/**
 * Native Win32 popup menu for the Windows system tray, executed in a Bun Worker.
 *
 * Workaround for blackboardsh/electrobun#649 in Electrobun 2.0.8:
 * `Tray.setMenu()` registers menus with `MNS_NOTIFYBYPOS`, causing Win32
 * `TrackPopupMenu(TPM_RETURNCMD)` to return 0-based item positions while
 * Electrobun's handler expects command IDs starting at 2024 — silently dropping
 * every tray menu click on Windows.
 *
 * When `Tray.setMenu()` is skipped on Windows, Electrobun fires `"tray-clicked"`
 * with `action: ""` on left/right click. We render our own native Win32 popup
 * menu via `user32.dll` (without `MNS_NOTIFYBYPOS`) inside a dedicated Bun Worker
 * so `TrackPopupMenu`'s modal loop never blocks Bun's main event loop.
 */
import type { MenuItemConfig } from "electrobun/main";

export type WinTrayWorkerEntry =
	| { type: "separator" }
	| { type: "item"; id: number; label: string; enabled: boolean; checked: boolean };

export interface PreparedWinTrayMenu {
	entries: WinTrayWorkerEntry[];
	actionsById: Map<number, string>;
}

const FIRST_COMMAND_ID = 1001;
const CANCEL_COOLDOWN_MS = 200;

/** Escape `&` so Win32 `AppendMenuW` draws literal ampersands instead of mnemonic underlines. */
export function escapeWinMenuLabel(label: string): string {
	return label.replace(/&/g, "&&");
}

/** Flatten Electrobun menu items into Win32 worker entries and a command-ID → action lookup. */
export function prepareWinTrayMenu(items: readonly MenuItemConfig[]): PreparedWinTrayMenu {
	const entries: WinTrayWorkerEntry[] = [];
	const actionsById = new Map<number, string>();
	let nextId = FIRST_COMMAND_ID;

	for (const item of items) {
		if (item.type !== "normal") {
			entries.push({ type: "separator" });
			continue;
		}
		if (item.hidden) continue;

		const id = nextId++;
		entries.push({
			type: "item",
			id,
			label: escapeWinMenuLabel(item.label || ""),
			enabled: item.enabled !== false,
			checked: Boolean(item.checked),
		});
		if (item.action) {
			actionsById.set(id, item.action);
		}
	}

	return { entries, actionsById };
}

const WORKER_SOURCE = `
import { dlopen, FFIType, ptr } from "bun:ffi";

const WS_EX_TOOLWINDOW = 0x00000080;
const WS_POPUP = 0x80000000;
const MF_STRING = 0x0000;
const MF_GRAYED = 0x0001;
const MF_CHECKED = 0x0008;
const MF_SEPARATOR = 0x0800;
const TPM_LEFTALIGN = 0x0000;
const TPM_RIGHTBUTTON = 0x0002;
const TPM_BOTTOMALIGN = 0x0020;
const TPM_NONOTIFY = 0x0080;
const TPM_RETURNCMD = 0x0100;
const WM_NULL = 0x0000;

const user32 = dlopen("user32.dll", {
	CreateWindowExW: {
		args: [
			FFIType.u32,
			FFIType.ptr,
			FFIType.ptr,
			FFIType.u32,
			FFIType.i32,
			FFIType.i32,
			FFIType.i32,
			FFIType.i32,
			FFIType.ptr,
			FFIType.ptr,
			FFIType.ptr,
			FFIType.ptr,
		],
		returns: FFIType.ptr,
	},
	DestroyWindow: { args: [FFIType.ptr], returns: FFIType.i32 },
	CreatePopupMenu: { args: [], returns: FFIType.ptr },
	AppendMenuW: {
		args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.ptr],
		returns: FFIType.i32,
	},
	GetCursorPos: { args: [FFIType.ptr], returns: FFIType.i32 },
	SetForegroundWindow: { args: [FFIType.ptr], returns: FFIType.i32 },
	TrackPopupMenu: {
		args: [
			FFIType.ptr,
			FFIType.u32,
			FFIType.i32,
			FFIType.i32,
			FFIType.i32,
			FFIType.ptr,
			FFIType.ptr,
		],
		returns: FFIType.u32,
	},
	PostMessageW: {
		args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.i64],
		returns: FFIType.i32,
	},
	DestroyMenu: { args: [FFIType.ptr], returns: FFIType.i32 },
}).symbols;

const toWide = (text) => Buffer.from(text + "\\0", "utf16le");
const classBuf = toWide("STATIC");
const titleBuf = toWide("");
const cursorPt = new Int32Array(2);
let ownerHwnd = null;

function ensureOwnerWindow() {
	if (!ownerHwnd) {
		ownerHwnd = user32.CreateWindowExW(
			WS_EX_TOOLWINDOW,
			ptr(classBuf),
			ptr(titleBuf),
			WS_POPUP,
			0, 0, 0, 0,
			null, null, null, null,
		);
	}
	return ownerHwnd;
}

self.onmessage = (event) => {
	const msg = event.data;
	if (!msg || typeof msg !== "object") return;

	if (msg.type === "dispose") {
		if (ownerHwnd) {
			user32.DestroyWindow(ownerHwnd);
			ownerHwnd = null;
		}
		return;
	}

	if (msg.type !== "show") return;

	const id = msg.id;
	try {
		const hwnd = ensureOwnerWindow();
		const hMenu = user32.CreatePopupMenu();
		if (!hwnd || !hMenu) {
			if (hMenu) user32.DestroyMenu(hMenu);
			self.postMessage({ id, commandId: 0 });
			return;
		}

		// Keep wide-string buffers rooted until the menu is destroyed.
		const wideBuffers = [];
		try {
			for (const entry of msg.entries) {
				if (entry.type === "separator") {
					user32.AppendMenuW(hMenu, MF_SEPARATOR, 0n, null);
				} else {
					let flags = MF_STRING;
					if (!entry.enabled) flags |= MF_GRAYED;
					if (entry.checked) flags |= MF_CHECKED;
					const labelBuf = toWide(entry.label);
					wideBuffers.push(labelBuf);
					user32.AppendMenuW(hMenu, flags, BigInt(entry.id), ptr(labelBuf));
				}
			}

			cursorPt[0] = 0;
			cursorPt[1] = 0;
			user32.GetCursorPos(ptr(cursorPt));
			// KB135788: focus the hidden owner before TrackPopupMenu and post WM_NULL after
			// so clicking outside dismisses the popup and subsequent opens stay responsive.
			user32.SetForegroundWindow(hwnd);
			const commandId = user32.TrackPopupMenu(
				hMenu,
				TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON | TPM_BOTTOMALIGN | TPM_LEFTALIGN,
				cursorPt[0],
				cursorPt[1],
				0,
				hwnd,
				null,
			);
			user32.PostMessageW(hwnd, WM_NULL, 0n, 0n);
			self.postMessage({ id, commandId });
		} finally {
			user32.DestroyMenu(hMenu);
			wideBuffers.length = 0;
		}
	} catch (err) {
		self.postMessage({ id, commandId: 0, error: String(err) });
	}
};
`;

interface PendingPopup {
	id: number;
	resolve: (action: string | null) => void;
	actionsById: Map<number, string>;
}

let worker: Worker | null = null;
let workerBlobUrl: string | null = null;
let pending: PendingPopup | null = null;
let nextRequestId = 1;
let lastCancelledAt = 0;

function resetWorker(terminate = true) {
	const currentPending = pending;
	pending = null;
	if (currentPending) {
		currentPending.resolve(null);
	}

	const currentWorker = worker;
	worker = null;
	if (currentWorker) {
		currentWorker.onmessage = null;
		currentWorker.onerror = null;
		if (terminate) {
			try {
				currentWorker.terminate();
			} catch {}
		}
	}

	if (workerBlobUrl) {
		try {
			URL.revokeObjectURL(workerBlobUrl);
		} catch {}
		workerBlobUrl = null;
	}
}

function getWorker(): Worker {
	if (worker) return worker;

	const blob = new Blob([WORKER_SOURCE], { type: "application/javascript" });
	workerBlobUrl = URL.createObjectURL(blob);
	const created = new Worker(workerBlobUrl);
	// Never keep the Bun process alive if the app exits while idle.
	(created as Worker & { unref?: () => void }).unref?.();

	created.onmessage = (event: MessageEvent<{ id?: number; commandId?: number; error?: string }>) => {
		const data = event.data;
		if (!pending || !data || data.id !== pending.id) return;
		const current = pending;
		pending = null;
		if (data.error) {
			console.warn("[Torrent Radio Desktop] Win32 tray popup error:", data.error);
		}
		const commandId = typeof data.commandId === "number" ? data.commandId : 0;
		if (commandId === 0) {
			lastCancelledAt = Date.now();
			current.resolve(null);
			return;
		}
		current.resolve(current.actionsById.get(commandId) ?? null);
	};

	created.onerror = (event: ErrorEvent) => {
		console.warn("[Torrent Radio Desktop] Win32 tray worker failed:", event.message || event);
		resetWorker(true);
	};

	worker = created;
	return created;
}

/** Show a native Win32 popup menu at the cursor and return the selected item's action (or null). */
export function showWindowsTrayMenu(items: readonly MenuItemConfig[]): Promise<string | null> {
	if (process.platform !== "win32") return Promise.resolve(null);
	if (pending) return Promise.resolve(null);
	if (Date.now() - lastCancelledAt < CANCEL_COOLDOWN_MS) return Promise.resolve(null);

	const { entries, actionsById } = prepareWinTrayMenu(items);
	if (entries.length === 0) return Promise.resolve(null);

	return new Promise<string | null>((resolve) => {
		const id = nextRequestId++;
		pending = { id, resolve, actionsById };
		try {
			getWorker().postMessage({ type: "show", id, entries });
		} catch (err) {
			console.warn("[Torrent Radio Desktop] Failed to open Win32 tray menu:", err);
			resetWorker(true);
		}
	});
}

/** Terminate the background Win32 tray menu worker and release its resources. */
export function disposeWindowsTrayMenu(): void {
	if (worker && !pending) {
		try {
			worker.postMessage({ type: "dispose" });
		} catch {}
	}
	resetWorker(true);
}
