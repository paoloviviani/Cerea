import { describe, expect, it } from "vitest";
import {
	loginDefaultDue,
	removesBackgroundService,
	startsHidden,
	trayNoticeDue,
	trayNoticeText,
} from "../src/main/desktopOnly.ts";

describe("starting at login straight into the tray", () => {
	it("starts hidden when opened with --hidden or by the login item, and a tray exists", () => {
		expect(
			startsHidden({ argv: ["Cerea", "--hidden"], wasOpenedAtLogin: false, hasTray: true })
		).toBe(true);
		expect(startsHidden({ argv: ["Cerea"], wasOpenedAtLogin: true, hasTray: true })).toBe(true);
	});
	it("opens the window as usual otherwise, or when there is no tray to come back by", () => {
		expect(startsHidden({ argv: ["Cerea"], wasOpenedAtLogin: false, hasTray: true })).toBe(false);
		expect(
			startsHidden({ argv: ["Cerea", "--hidden"], wasOpenedAtLogin: false, hasTray: false })
		).toBe(false);
	});
});

describe("start at login is turned on once, after pairing", () => {
	it("is due for a paired computer that has not had the default yet", () => {
		expect(loginDefaultDue({ paired: true, defaultedBefore: false })).toBe(true);
	});
	it("is not due before pairing, and never again once it was set", () => {
		expect(loginDefaultDue({ paired: false, defaultedBefore: false })).toBe(false);
		expect(loginDefaultDue({ paired: true, defaultedBefore: true })).toBe(false);
	});
});

describe("the background service left by the old option", () => {
	it("is removed at startup when it is installed, and left alone when it is not", () => {
		expect(removesBackgroundService(true)).toBe(true);
		expect(removesBackgroundService(false)).toBe(false);
	});
});

describe("the one-time tray notice", () => {
	it("is due the first time the window closes into the tray", () => {
		expect(trayNoticeDue({ closingIntoTray: true, shownBefore: false })).toBe(true);
	});
	it("is not due again once it was shown", () => {
		expect(trayNoticeDue({ closingIntoTray: true, shownBefore: true })).toBe(false);
	});
	it("is not due when the app is quitting, or there is no tray", () => {
		expect(trayNoticeDue({ closingIntoTray: false, shownBefore: false })).toBe(false);
	});
});

describe("the tray notice's text", () => {
	it("says menu bar on a Mac and system tray elsewhere", () => {
		expect(trayNoticeText("darwin").body).toBe(
			"Cerea is still running in the menu bar; quit it from the icon."
		);
		expect(trayNoticeText("win32").body).toBe(
			"Cerea is still running in the system tray; quit it from the icon."
		);
		expect(trayNoticeText("linux").body).toMatch(/system tray/);
	});
});
