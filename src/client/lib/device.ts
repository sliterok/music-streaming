import { describeDevice } from "../../shared/rtc-protocol.ts";

const DEVICE_ID_KEY = "radio_device_id";

function createDeviceId(): string {
	return `dev_${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36)}`;
}

export const myDeviceId: string = (() => {
	try {
		const existing = localStorage.getItem(DEVICE_ID_KEY);
		if (existing) return existing;
		const created = createDeviceId();
		localStorage.setItem(DEVICE_ID_KEY, created);
		return created;
	} catch {
		return createDeviceId();
	}
})();

export const myDeviceName: string = describeDevice(navigator.userAgent);

/** Phones control volume in hardware; the page keeps the element at full volume. */
export const isMobileScreen: boolean =
	window.innerWidth <= 640 || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

export function isPhoneDevice(): boolean {
	return window.innerWidth <= 768 || ("ontouchstart" in window && window.innerWidth <= 1024);
}
