import { EMBEDDED_NODE_DATACHANNEL } from "../../../.cottontail-tmp/embedded-native-addons.ts";
import { loadEmbeddedNativeAddon } from "./native-loader.ts";

class UnsupportedNativeClass {
	constructor() {
		throw new Error("WebRTC native addon unavailable on this target architecture");
	}
}

function createFallbackStub() {
	return {
		preload() {},
		initLogger() {},
		cleanup() {},
		setSctpSettings() {},
		getLibraryVersion() {
			return "0.0.0-stub";
		},
		Audio: UnsupportedNativeClass,
		Video: UnsupportedNativeClass,
		Track: UnsupportedNativeClass,
		DataChannel: UnsupportedNativeClass,
		PeerConnection: UnsupportedNativeClass,
		WebSocket: UnsupportedNativeClass,
		WebSocketServer: UnsupportedNativeClass,
		IceUdpMuxListener: UnsupportedNativeClass,
		RtpPacketizationConfig: UnsupportedNativeClass,
		PacingHandler: UnsupportedNativeClass,
		RtcpReceivingSession: UnsupportedNativeClass,
		RtcpNackResponder: UnsupportedNativeClass,
		RtcpSrReporter: UnsupportedNativeClass,
		RtpPacketizer: UnsupportedNativeClass,
		H264RtpPacketizer: UnsupportedNativeClass,
		H265RtpPacketizer: UnsupportedNativeClass,
		AV1RtpPacketizer: UnsupportedNativeClass,
	};
}

let addon: Record<string, unknown>;
try {
	addon =
		loadEmbeddedNativeAddon("node_datachannel", EMBEDDED_NODE_DATACHANNEL) ||
		createFallbackStub();
} catch (err) {
	console.warn("[Local P2P] node-datachannel fallback stub active:", err);
	addon = createFallbackStub();
}

export default addon;
