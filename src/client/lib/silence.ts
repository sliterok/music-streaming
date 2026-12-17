/**
 * Builds a looping silent WAV used as a media-session keepalive while the main
 * player swaps tracks. Chromium only keeps a media session (and the Windows
 * SMTC entry) for players longer than a few seconds, so the clip is 10 s long.
 */
export function createSilentWavUrl(seconds = 10, sampleRate = 8000): string {
	const numSamples = seconds * sampleRate;
	const bytesPerSample = 2;
	const dataSize = numSamples * bytesPerSample;
	const buffer = new ArrayBuffer(44 + dataSize);
	const view = new DataView(buffer);
	const writeAscii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
	};

	writeAscii(0, "RIFF");
	view.setUint32(4, 36 + dataSize, true);
	writeAscii(8, "WAVE");
	writeAscii(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * bytesPerSample, true);
	view.setUint16(32, bytesPerSample, true);
	view.setUint16(34, 16, true);
	writeAscii(36, "data");
	view.setUint32(40, dataSize, true);
	// Sample data stays zeroed: digital silence.

	return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}
