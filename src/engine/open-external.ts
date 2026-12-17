import { spawn } from "node:child_process";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "magnet:"]);

export function isOpenableExternalUrl(raw: unknown): raw is string {
	if (typeof raw !== "string" || raw.length > 16_384) return false;
	try {
		return ALLOWED_PROTOCOLS.has(new URL(raw).protocol);
	} catch {
		return false;
	}
}

/**
 * Opens a URL with the operating system's default handler. Used when the engine
 * runs without the Electrobun shell. Arguments are passed without a shell, so
 * characters such as `&` in magnet links are not interpreted.
 */
export function openWithSystemHandler(url: string): boolean {
	if (!isOpenableExternalUrl(url)) return false;
	const [command, args] =
		process.platform === "win32"
			? ["rundll32", ["url.dll,FileProtocolHandler", url]]
			: process.platform === "darwin"
				? ["open", [url]]
				: ["xdg-open", [url]];
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore" });
		child.on("error", (err) => console.warn("[Open External] Failed:", err.message));
		child.unref();
		return true;
	} catch (err) {
		console.warn("[Open External] Failed:", (err as Error).message);
		return false;
	}
}
