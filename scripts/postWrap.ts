import fs from "node:fs";
import path from "node:path";

/**
 * On macOS, ensure Info.plist inside any generated .app bundle explicitly enables
 * NSAllowsLocalNetworking so an https:// VDS page loaded in WKWebView can stream
 * audio from the local http://127.0.0.1:<port> P2P engine without ATS blocks.
 */
if (process.platform === "darwin" && fs.existsSync("build")) {
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name.endsWith(".app")) {
					const plistPath = path.join(full, "Contents", "Info.plist");
					if (fs.existsSync(plistPath)) {
						const xml = fs.readFileSync(plistPath, "utf8");
						if (!xml.includes("NSAllowsLocalNetworking")) {
							const atsBlock = `\t<key>NSAppTransportSecurity</key>\n\t<dict>\n\t\t<key>NSAllowsLocalNetworking</key>\n\t\t<true/>\n\t</dict>\n</dict>\n</plist>`;
							const patched = xml.replace(/<\/dict>\s*<\/plist>\s*$/, atsBlock);
							if (patched !== xml) {
								fs.writeFileSync(plistPath, patched, "utf8");
								console.log(`[postWrap] Patched NSAllowsLocalNetworking in ${plistPath}`);
							}
						}
					}
				} else {
					walk(full);
				}
			}
		}
	};
	walk("build");
}
