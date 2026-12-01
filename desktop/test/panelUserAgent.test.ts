import { describe, expect, it } from "vitest";
import { withoutElectronToken } from "../src/main/panelUserAgent.ts";

const mac = (electron: string) =>
	`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) cerea-desktop/0.68.0 Chrome/156.0.8078.96${electron} Safari/537.36`;

describe("withoutElectronToken", () => {
	it("drops only the Electron token and its space", () => {
		expect(withoutElectronToken(mac(" Electron/45.3.0"))).toBe(mac(""));
	});
	it("keeps the app token, Chrome and the platform", () => {
		const out = withoutElectronToken(mac(" Electron/45.3.0"));
		expect(out).toContain("cerea-desktop/0.68.0");
		expect(out).toContain("Chrome/156.0.8078.96");
		expect(out).toContain("Macintosh; Intel Mac OS X 10_15_7");
		expect(out).not.toContain("Electron");
	});
	it.each(["1.0.0", "9.12.7", "45.3.0", "123.0.6312.5", "45"])("handles version %s", (v) => {
		expect(withoutElectronToken(mac(` Electron/${v}`))).toBe(mac(""));
	});
	it("leaves a string without the token as it is", () => {
		expect(withoutElectronToken(mac(""))).toBe(mac(""));
		expect(withoutElectronToken("")).toBe("");
	});
	it("is idempotent", () => {
		const once = withoutElectronToken(mac(" Electron/45.3.0"));
		expect(withoutElectronToken(once)).toBe(once);
	});
	it("does not touch a token that only contains the word", () => {
		expect(withoutElectronToken("X MyElectron/1.0 Y")).toBe("X MyElectron/1.0 Y");
	});
	it("handles the token at the end", () => {
		expect(withoutElectronToken("A/1 Electron/2.0.0")).toBe("A/1");
	});
});
