import { EMBEDDED_UTP_NATIVE } from "../../../.cottontail-tmp/embedded-native-addons.ts";
import { loadEmbeddedNativeAddon } from "./native-loader.ts";

function nodeGypBuildShim(dir?: string) {
	const target = String(dir || "").replace(/\\/g, "/");
	if (target.includes("utp-native") || !target) {
		const binding = loadEmbeddedNativeAddon("utp_native", EMBEDDED_UTP_NATIVE);
		if (binding) return binding;
	}
	throw new Error(`No embedded native prebuild packaged for: ${target}`);
}

export default nodeGypBuildShim;
module.exports = nodeGypBuildShim;
