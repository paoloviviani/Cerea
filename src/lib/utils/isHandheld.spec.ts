import { describe, expect, it } from "vitest";
import { isHandheld } from "./isHandheld";

const AGENTS = {
	iphone:
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
	ipad: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
	android:
		"Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
	mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
	windows:
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
	linux: "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
};

describe("isHandheld", () => {
	it.each([
		["an iPhone", AGENTS.iphone, 5],
		["an iPad", AGENTS.ipad, 5],
		["an iPad with its desktop user agent", AGENTS.mac, 5],
		["an Android phone", AGENTS.android, 5],
	])("is true for %s", (_name, userAgent, maxTouchPoints) => {
		expect(isHandheld({ userAgent, maxTouchPoints })).toBe(true);
	});

	it.each([
		["a Mac", AGENTS.mac, 0],
		["a Windows computer with a touch screen", AGENTS.windows, 10],
		["Linux with Firefox", AGENTS.linux, 0],
	])("is false for %s", (_name, userAgent, maxTouchPoints) => {
		expect(isHandheld({ userAgent, maxTouchPoints })).toBe(false);
	});
});
