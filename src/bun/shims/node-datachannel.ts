import addon from "./node-datachannel-binding.ts";

export function preload() {
	return (addon as any).preload?.();
}
export function initLogger(level: unknown, cb?: unknown) {
	return (addon as any).initLogger?.(level, cb);
}
export function cleanup() {
	return (addon as any).cleanup?.();
}
export function setSctpSettings(settings: unknown) {
	return (addon as any).setSctpSettings?.(settings);
}
export function getLibraryVersion() {
	return (addon as any).getLibraryVersion?.() ?? "0.0.0";
}

export const Audio = (addon as any).Audio;
export const Video = (addon as any).Video;
export const Track = (addon as any).Track;
export const DataChannel = (addon as any).DataChannel;
export const PeerConnection = (addon as any).PeerConnection;
export const WebSocket = (addon as any).WebSocket;
export const WebSocketServer = (addon as any).WebSocketServer;
export const DataChannelStream = (addon as any).DataChannelStream;
export const IceUdpMuxListener = (addon as any).IceUdpMuxListener;
export const RtpPacketizationConfig = (addon as any).RtpPacketizationConfig;
export const PacingHandler = (addon as any).PacingHandler;
export const RtcpReceivingSession = (addon as any).RtcpReceivingSession;
export const RtcpNackResponder = (addon as any).RtcpNackResponder;
export const RtcpSrReporter = (addon as any).RtcpSrReporter;
export const RtpPacketizer = (addon as any).RtpPacketizer;
export const H264RtpPacketizer = (addon as any).H264RtpPacketizer;
export const H265RtpPacketizer = (addon as any).H265RtpPacketizer;
export const AV1RtpPacketizer = (addon as any).AV1RtpPacketizer;

const defaultExport = {
	initLogger,
	cleanup,
	preload,
	setSctpSettings,
	getLibraryVersion,
	PacingHandler,
	RtcpReceivingSession,
	RtcpNackResponder,
	RtcpSrReporter,
	RtpPacketizationConfig,
	RtpPacketizer,
	H264RtpPacketizer,
	H265RtpPacketizer,
	AV1RtpPacketizer,
	Track,
	Video,
	Audio,
	DataChannel,
	PeerConnection,
	WebSocket,
	WebSocketServer,
	DataChannelStream,
	IceUdpMuxListener,
};

export default defaultExport;
