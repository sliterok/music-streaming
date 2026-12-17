/**
 * Packages an Electrobun build into per-platform release artifacts:
 *   Windows: portable .zip + NSIS -setup.exe
 *   Linux:   .deb, .rpm (when rpmbuild exists) and .AppImage
 *   macOS:   .dmg
 *
 * Usage: bun scripts/package-release.ts [x64|arm64]
 * Run `pnpm desktop:build` first; artifacts land in ./releases.
 */
import { execFileSync, spawnSync, type ExecFileSyncOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")) as { version?: string };
const version = String(process.env.RELEASE_VERSION || pkg.version || "1.0.0")
	.replace(/^v/i, "")
	.trim();
const targetArch = process.argv[2] || process.env.ELECTROBUN_ARCH || process.arch;
const platform = process.platform;
const isCI = Boolean(process.env.CI);

const releasesDir = path.resolve("releases");
fs.mkdirSync(releasesDir, { recursive: true });

function run(cmd: string, args: string[], opts: ExecFileSyncOptions = {}) {
	console.log(`[package] > ${cmd} ${args.join(" ")}`);
	execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function commandExists(cmd: string): boolean {
	const probe = platform === "win32" ? "where" : "which";
	return spawnSync(probe, [cmd], { stdio: "ignore" }).status === 0;
}

function findFileRecursive(rootDir: string, predicate: (name: string, full: string) => boolean): string | null {
	if (!rootDir || !fs.existsSync(rootDir)) return null;
	for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
		const full = path.join(rootDir, entry.name);
		if (entry.isDirectory()) {
			const found = findFileRecursive(full, predicate);
			if (found) return found;
		} else if (predicate(entry.name, full)) {
			return full;
		}
	}
	return null;
}

function findAppBundle(root: string): string | null {
	if (!fs.existsSync(root)) return null;
	for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const full = path.join(root, entry.name);
		if (entry.name.endsWith(".app")) return full;
		const nested = findAppBundle(full);
		if (nested) return nested;
	}
	return null;
}

function decompressTarZst(zstPath: string, outTarPath: string) {
	if (commandExists("zstd")) {
		run("zstd", ["-d", "-f", zstPath, "-o", outTarPath]);
		return;
	}
	const zigZstdName = platform === "win32" ? "zig-zstd.exe" : "zig-zstd";
	const localZigZstd =
		findFileRecursive(path.resolve("build"), (name) => name === zigZstdName) ||
		findFileRecursive(path.join(os.homedir(), ".hutch"), (name) => name === zigZstdName) ||
		findFileRecursive(path.join(process.env.LOCALAPPDATA || "", "electrobun"), (name) => name === zigZstdName);
	if (!localZigZstd) throw new Error("Neither zstd nor zig-zstd was found to decompress the .tar.zst payload");
	run(localZigZstd, ["decompress", "-i", zstPath, "-o", outTarPath, "--no-timing"]);
}

function extractElectrobunPayload(stageDir: string): string {
	const artifacts = path.resolve("artifacts");
	const zstFile =
		findFileRecursive(artifacts, (name) => name.endsWith(".tar.zst") && name.includes(targetArch)) ||
		findFileRecursive(artifacts, (name) => name.endsWith(".tar.zst"));
	if (!zstFile) throw new Error('No .tar.zst payload found in artifacts/. Run "pnpm desktop:build" first.');

	const tarPath = path.join(stageDir, "payload.tar");
	decompressTarZst(zstFile, tarPath);
	const extractRoot = path.join(stageDir, "extracted");
	fs.mkdirSync(extractRoot, { recursive: true });
	run("tar", ["-xf", tarPath, "-C", extractRoot]);
	fs.unlinkSync(tarPath);

	const first = fs.readdirSync(extractRoot, { withFileTypes: true }).find((e) => e.isDirectory());
	if (!first) throw new Error("Extracted payload contained no application directory");
	return path.join(extractRoot, first.name);
}

function buildNsisScript(appDir: string, setupExe: string, icoPath: string): string {
	const icon = fs.existsSync(icoPath) ? `!define MUI_ICON "${icoPath}"\n!define MUI_UNICON "${icoPath}"` : "";
	const uninstallKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TorrentRadio";
	return `
Unicode True
!include "MUI2.nsh"

Name "Torrent Radio"
OutFile "${setupExe.replace(/"/g, "")}"
InstallDir "$LOCALAPPDATA\\Programs\\TorrentRadio"
InstallDirRegKey HKCU "Software\\TorrentRadio" "Install_Dir"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define MUI_ABORTWARNING
${icon}

Function LaunchTorrentRadio
  SetOutPath "$INSTDIR\\bin"
  Exec '"$INSTDIR\\bin\\launcher.exe"'
FunctionEnd

!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Launch Torrent Radio"
!define MUI_FINISHPAGE_RUN_FUNCTION "LaunchTorrentRadio"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

Section "Torrent Radio" SecMain
  SectionIn RO
  ; The app keeps running in the tray after its window closes; stop it before overwriting files.
  nsExec::Exec 'taskkill /F /IM launcher.exe'
  SetOutPath "$INSTDIR"
  File /r "${appDir}\\*.*"

  WriteRegStr HKCU "Software\\TorrentRadio" "Install_Dir" "$INSTDIR"
  WriteRegStr HKCU "${uninstallKey}" "DisplayName" "Torrent Radio"
  WriteRegStr HKCU "${uninstallKey}" "DisplayVersion" "${version}"
  WriteRegStr HKCU "${uninstallKey}" "Publisher" "Torrent Radio"
  WriteRegStr HKCU "${uninstallKey}" "DisplayIcon" "$INSTDIR\\Resources\\app.ico"
  WriteRegStr HKCU "${uninstallKey}" "UninstallString" '"$INSTDIR\\Uninstall.exe"'
  WriteRegDWORD HKCU "${uninstallKey}" "NoModify" 1
  WriteRegDWORD HKCU "${uninstallKey}" "NoRepair" 1
  WriteUninstaller "$INSTDIR\\Uninstall.exe"

  CreateDirectory "$SMPROGRAMS\\Torrent Radio"
  SetOutPath "$INSTDIR\\bin"
  CreateShortcut "$SMPROGRAMS\\Torrent Radio\\Torrent Radio.lnk" "$INSTDIR\\bin\\launcher.exe" "" "$INSTDIR\\Resources\\app.ico" 0
  CreateShortcut "$DESKTOP\\Torrent Radio.lnk" "$INSTDIR\\bin\\launcher.exe" "" "$INSTDIR\\Resources\\app.ico" 0
SectionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /F /IM launcher.exe'
  Delete "$DESKTOP\\Torrent Radio.lnk"
  RMDir /r "$SMPROGRAMS\\Torrent Radio"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${uninstallKey}"
  DeleteRegKey HKCU "Software\\TorrentRadio"
SectionEnd
`.trim();
}

function packageWindows(stageDir: string) {
	const appDir = extractElectrobunPayload(stageDir);

	// Root launcher that starts from bin/ like the Start-menu shortcut does.
	fs.writeFileSync(
		path.join(appDir, "Torrent Radio.bat"),
		'@echo off\r\ncd /d "%~dp0bin"\r\nstart "" "%~dp0bin\\launcher.exe" %*\r\n',
		"utf8",
	);

	const portableZip = path.join(releasesDir, `TorrentRadio-${version}-windows-${targetArch}-portable.zip`);
	if (fs.existsSync(portableZip)) fs.unlinkSync(portableZip);
	run("tar", ["-a", "-cf", portableZip, "-C", path.dirname(appDir), path.basename(appDir)]);
	console.log(`[package] Created portable archive: ${portableZip}`);

	const candidates = [
		process.env.MAKENSIS_PATH,
		commandExists("makensis") ? "makensis" : undefined,
		"C:\\Program Files (x86)\\NSIS\\makensis.exe",
		"C:\\Program Files\\NSIS\\makensis.exe",
	].filter((c): c is string => Boolean(c));
	const makensis = candidates.find((c) => c === "makensis" || fs.existsSync(c));
	if (!makensis) {
		if (isCI) throw new Error("makensis (NSIS) not found on CI runner");
		console.warn("[package] NSIS (makensis) is not installed; skipping -setup.exe (portable.zip is ready).");
		return;
	}

	const setupExe = path.join(releasesDir, `TorrentRadio-${version}-windows-${targetArch}-setup.exe`);
	const nsiPath = path.join(stageDir, "installer.nsi");
	fs.writeFileSync(nsiPath, `${buildNsisScript(appDir, setupExe, path.join(appDir, "Resources", "app.ico"))}\n`, "utf8");
	run(makensis, [nsiPath]);
	console.log(`[package] Created Windows NSIS installer: ${setupExe}`);
}

function packageLinux(stageDir: string) {
	const appDir = extractElectrobunPayload(stageDir);
	const debArch = targetArch === "arm64" ? "arm64" : "amd64";
	const rpmArch = targetArch === "arm64" ? "aarch64" : "x86_64";
	const iconSrc = path.resolve("assets/icon.png");

	for (const binName of ["launcher", "bun", "bspatch", "zig-zstd"]) {
		const p = path.join(appDir, "bin", binName);
		if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
	}

	fs.writeFileSync(
		path.join(appDir, "torrent-radio"),
		'#!/bin/sh\nSELF="$(readlink -f "$0")"\nHERE="$(dirname "$SELF")"\nexport LD_LIBRARY_PATH="$HERE/bin${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\ncd "$HERE/bin" || exit 1\nexec ./launcher "$@"\n',
		{ mode: 0o755 },
	);

	const desktopEntry = `[Desktop Entry]
Name=Torrent Radio
Comment=Zero-server P2P BitTorrent music radio
Exec=torrent-radio
Icon=torrent-radio
Terminal=false
Type=Application
Categories=AudioVideo;Audio;Music;Player;
`;

	// 1. .deb
	const debRoot = path.join(stageDir, "deb_root");
	const debApplications = path.join(debRoot, "usr", "share", "applications");
	const debIcons = path.join(debRoot, "usr", "share", "icons", "hicolor", "256x256", "apps");
	for (const dir of [path.join(debRoot, "DEBIAN"), path.join(debRoot, "opt", "torrent-radio"), path.join(debRoot, "usr", "bin"), debApplications, debIcons]) {
		fs.mkdirSync(dir, { recursive: true });
	}
	fs.cpSync(appDir, path.join(debRoot, "opt", "torrent-radio"), { recursive: true });
	fs.symlinkSync("/opt/torrent-radio/torrent-radio", path.join(debRoot, "usr", "bin", "torrent-radio"));
	fs.writeFileSync(path.join(debApplications, "torrent-radio.desktop"), desktopEntry);
	fs.copyFileSync(iconSrc, path.join(debIcons, "torrent-radio.png"));
	fs.writeFileSync(
		path.join(debRoot, "DEBIAN", "control"),
		`Package: torrent-radio
Version: ${version}
Section: sound
Priority: optional
Architecture: ${debArch}
Depends: libc6 (>= 2.38), libstdc++6 (>= 13.1), libgtk-3-0t64 | libgtk-3-0, libwebkit2gtk-4.1-0, libayatana-appindicator3-1 | libappindicator3-1, librsvg2-2
Maintainer: Torrent Radio <noreply@github.com>
Description: Zero-server P2P BitTorrent music radio desktop client
`,
	);
	const outDeb = path.join(releasesDir, `TorrentRadio-${version}-linux-${debArch}.deb`);
	run("dpkg-deb", ["--build", "--root-owner-group", debRoot, outDeb]);
	console.log(`[package] Created Debian package: ${outDeb}`);

	// 2. .rpm
	if (commandExists("rpmbuild")) {
		const rpmTop = path.join(stageDir, "rpmbuild");
		for (const sub of ["BUILD", "RPMS", "SOURCES", "SPECS", "SRPMS"]) fs.mkdirSync(path.join(rpmTop, sub), { recursive: true });
		const specPath = path.join(rpmTop, "SPECS", "torrent-radio.spec");
		fs.writeFileSync(
			specPath,
			`Name: torrent-radio
Version: ${version.replace(/-/g, "_")}
Release: 1
Summary: Zero-server P2P BitTorrent music radio desktop client
License: MIT
AutoReqProv: no
Requires: gtk3, webkit2gtk4.1, libappindicator-gtk3, librsvg2

%description
Zero-server P2P BitTorrent music radio desktop client.

%install
mkdir -p %{buildroot}/opt/torrent-radio
cp -a "${appDir}/." %{buildroot}/opt/torrent-radio/
mkdir -p %{buildroot}/usr/bin
ln -sf /opt/torrent-radio/torrent-radio %{buildroot}/usr/bin/torrent-radio
mkdir -p %{buildroot}/usr/share/applications
cp "${path.join(debApplications, "torrent-radio.desktop")}" %{buildroot}/usr/share/applications/torrent-radio.desktop
mkdir -p %{buildroot}/usr/share/icons/hicolor/256x256/apps
cp "${iconSrc}" %{buildroot}/usr/share/icons/hicolor/256x256/apps/torrent-radio.png

%files
/opt/torrent-radio
/usr/bin/torrent-radio
/usr/share/applications/torrent-radio.desktop
/usr/share/icons/hicolor/256x256/apps/torrent-radio.png
`,
		);
		run("rpmbuild", ["-bb", "--define", `_topdir ${rpmTop}`, "--target", rpmArch, specPath]);
		const builtRpm = findFileRecursive(path.join(rpmTop, "RPMS"), (n) => n.endsWith(".rpm"));
		if (!builtRpm) throw new Error("rpmbuild finished without producing an .rpm");
		const outRpm = path.join(releasesDir, `TorrentRadio-${version}-linux-${rpmArch}.rpm`);
		fs.copyFileSync(builtRpm, outRpm);
		console.log(`[package] Created RPM package: ${outRpm}`);
	}

	// 3. .AppImage
	const appImageTool = process.env.APPIMAGETOOL_PATH || (commandExists("appimagetool") ? "appimagetool" : null);
	if (appImageTool) {
		const appDirRoot = path.join(stageDir, "TorrentRadio.AppDir");
		fs.mkdirSync(path.join(appDirRoot, "opt", "torrent-radio"), { recursive: true });
		fs.cpSync(appDir, path.join(appDirRoot, "opt", "torrent-radio"), { recursive: true });
		fs.writeFileSync(
			path.join(appDirRoot, "AppRun"),
			'#!/bin/sh\nSELF="$(readlink -f "$0")"\nHERE="$(dirname "$SELF")"\nexport LD_LIBRARY_PATH="$HERE/opt/torrent-radio/bin${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\ncd "$HERE/opt/torrent-radio/bin" || exit 1\nexec ./launcher "$@"\n',
			{ mode: 0o755 },
		);
		fs.writeFileSync(path.join(appDirRoot, "torrent-radio.desktop"), desktopEntry.replace("Exec=torrent-radio", "Exec=AppRun"));
		fs.copyFileSync(iconSrc, path.join(appDirRoot, "torrent-radio.png"));
		fs.copyFileSync(iconSrc, path.join(appDirRoot, ".DirIcon"));
		const outAppImage = path.join(releasesDir, `TorrentRadio-${version}-linux-${rpmArch}.AppImage`);
		run(appImageTool, ["--appimage-extract-and-run", appDirRoot, outAppImage], { env: { ...process.env, ARCH: rpmArch } });
		fs.chmodSync(outAppImage, 0o755);
		console.log(`[package] Created AppImage: ${outAppImage}`);
	} else if (isCI) {
		throw new Error("appimagetool not configured on Linux CI runner");
	}
}

function packageMacOS(stageDir: string) {
	const outDmg = path.join(releasesDir, `TorrentRadio-${version}-macos-${targetArch}.dmg`);
	const artifacts = path.resolve("artifacts");
	const existingDmg =
		findFileRecursive(artifacts, (name) => name.endsWith(".dmg") && name.includes(targetArch)) ||
		findFileRecursive(artifacts, (name) => name.endsWith(".dmg"));
	if (existingDmg) {
		fs.copyFileSync(existingDmg, outDmg);
		console.log(`[package] Copied Electrobun DMG artifact: ${outDmg}`);
		return;
	}

	let appBundle = findAppBundle(path.resolve("build"));
	if (!appBundle) {
		const extracted = extractElectrobunPayload(stageDir);
		appBundle = extracted.endsWith(".app") ? extracted : findAppBundle(path.dirname(extracted));
	}
	if (!appBundle) throw new Error("Could not locate a macOS .app bundle or .dmg artifact");

	const dmgFolder = path.join(stageDir, "dmg_root");
	fs.mkdirSync(dmgFolder, { recursive: true });
	run("cp", ["-R", appBundle, path.join(dmgFolder, path.basename(appBundle))]);
	fs.symlinkSync("/Applications", path.join(dmgFolder, "Applications"));
	run("hdiutil", ["create", "-volname", "Torrent Radio", "-srcfolder", dmgFolder, "-ov", "-format", "UDZO", outDmg]);
	console.log(`[package] Created macOS DMG: ${outDmg}`);
}

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "torrent-radio-pkg-"));
try {
	if (platform === "win32") packageWindows(stageDir);
	else if (platform === "linux") packageLinux(stageDir);
	else if (platform === "darwin") packageMacOS(stageDir);
	else throw new Error(`Unsupported platform: ${platform}`);
} finally {
	try {
		fs.rmSync(stageDir, { recursive: true, force: true });
	} catch {}
}
