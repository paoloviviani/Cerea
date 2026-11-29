import { describe, expect, it } from "vitest";
import {
	bootoutNotLoaded,
	connectorFound,
	connectorNoticeDue,
	isRemoveChoice,
	loginDefaultDue,
	loginSettledAtStart,
	serviceChoice,
	serviceNoticeDue,
	startsHidden,
	stopMessage,
	stopOutcome,
	trayNote,
	trayNoticeDue,
	trayNoticeText,
} from "../src/main/desktopOnly.ts";
import { hasTrayHost, parseNameHasOwner, trayUsable } from "../src/main/trayHost.ts";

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
		expect(startsHidden({ argv: ["Cerea"], wasOpenedAtLogin: true, hasTray: false })).toBe(false);
	});
});

describe("start at login is turned on at a pairing in this version only", () => {
	it("is due when a computer is paired now and the default was not decided yet", () => {
		expect(loginDefaultDue({ pairedNow: true, defaultedBefore: false })).toBe(true);
	});
	it("is not due without a pairing event, and never again once decided", () => {
		expect(loginDefaultDue({ pairedNow: false, defaultedBefore: false })).toBe(false);
		expect(loginDefaultDue({ pairedNow: true, defaultedBefore: true })).toBe(false);
	});
	it("settles a computer paired before this version at a start, without turning login on", () => {
		expect(loginSettledAtStart({ paired: true, defaultedBefore: false })).toBe(true);
		expect(loginSettledAtStart({ paired: false, defaultedBefore: false })).toBe(false);
		expect(loginSettledAtStart({ paired: true, defaultedBefore: true })).toBe(false);
	});
});

describe("the background service dialog", () => {
	it("is due when a service is installed and not answered yet", () => {
		expect(serviceNoticeDue({ installed: true, answered: false })).toBe(true);
	});
	it("is not due when there is no service, or it was answered (Keep it remembers)", () => {
		expect(serviceNoticeDue({ installed: false, answered: false })).toBe(false);
		expect(serviceNoticeDue({ installed: true, answered: true })).toBe(false);
	});
	it("removes the service on Remove it, and turns login on only when its box is checked", () => {
		expect(isRemoveChoice(0)).toBe(true);
		expect(serviceChoice({ response: 0, checked: true })).toEqual({
			remove: true,
			startAtLogin: true,
			answer: "removed",
		});
		expect(serviceChoice({ response: 0, checked: false })).toEqual({
			remove: true,
			startAtLogin: false,
			answer: "removed",
		});
	});
	it("keeps the service on Keep it (or Esc), remembers it, and never turns login on", () => {
		expect(serviceChoice({ response: 1, checked: true })).toEqual({
			remove: false,
			startAtLogin: false,
			answer: "kept",
		});
	});
});

describe("the retired connector dialog (a Mac)", () => {
	it("is due on a Mac when anything of the connector is found and it was not answered", () => {
		expect(
			connectorNoticeDue({
				platform: "darwin",
				found: ["/Applications/Cerea connector.app"],
				answered: false,
			})
		).toBe(true);
	});
	it("is not due on other systems, with nothing found, or once answered", () => {
		expect(connectorNoticeDue({ platform: "linux", found: ["x"], answered: false })).toBe(false);
		expect(connectorNoticeDue({ platform: "darwin", found: [], answered: false })).toBe(false);
		expect(connectorNoticeDue({ platform: "darwin", found: ["x"], answered: true })).toBe(false);
	});
	it("lists the LaunchAgent and the app in either Applications folder that exist", () => {
		const present = new Set([
			"/home/m/Library/LaunchAgents/org.cerea.connector.plist",
			"/home/m/Applications/Cerea connector.app",
		]);
		expect(connectorFound("/home/m", (p) => present.has(p))).toEqual({
			plist: "/home/m/Library/LaunchAgents/org.cerea.connector.plist",
			apps: ["/home/m/Applications/Cerea connector.app"],
		});
		expect(connectorFound("/home/m", () => false)).toEqual({ plist: undefined, apps: [] });
	});
	it("treats a bootout that only says the service is not loaded as nothing to stop", () => {
		expect(bootoutNotLoaded("Boot-out failed: 113: Could not find service")).toBe(true);
		expect(bootoutNotLoaded("Boot-out failed: 3: No such process")).toBe(true);
		expect(bootoutNotLoaded("Boot-out failed: 5: Input/output error")).toBe(false);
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

describe("the galopin tab's note when there is no tray icon", () => {
	it("says nothing when the app has its icon", () => {
		expect(trayNote({ platform: "linux", hasTray: true, noHost: false })).toBeUndefined();
	});
	it("says closing quits on a Linux desktop with no tray host", () => {
		expect(trayNote({ platform: "linux", hasTray: false, noHost: true })).toMatch(
			/no system tray.*quits Cerea/
		);
	});
	it("says the Dock keeps the app on a Mac whose icon could not be created", () => {
		expect(trayNote({ platform: "darwin", hasTray: false, noHost: false })).toMatch(/Dock/);
	});
	it("says closing quits on Windows when the icon could not be created", () => {
		expect(trayNote({ platform: "win32", hasTray: false, noHost: false })).toMatch(/quits Cerea/);
	});
});

describe("what Stop it came to", () => {
	it("is stopped when the process ended and nothing came back", () => {
		expect(stopOutcome({ gone: true, restarted: false })).toBe("stopped");
		expect(stopMessage("stopped")).toBe("Stopped.");
	});
	it("is restarted when a galopin with the same command line is running again", () => {
		expect(stopOutcome({ gone: true, restarted: true })).toBe("restarted");
		expect(stopMessage("restarted")).toMatch(/restarted by a background service/);
	});
	it("is still running when the process did not end", () => {
		expect(stopOutcome({ gone: false, restarted: false })).toBe("still-running");
		expect(stopMessage("still-running")).not.toBe("Stopped.");
	});
});

describe("whether a Linux desktop has a tray host", () => {
	it("reads dbus-send's boolean reply", () => {
		const reply =
			"method return time=1732874400.1 sender=:1.0 -> destination=:1.5 serial=3 reply_serial=2\n   boolean true\n";
		expect(parseNameHasOwner(reply)).toBe(true);
		expect(hasTrayHost(reply)).toBe(true);
	});
	it("is no host for false, an empty or missing reply", () => {
		expect(parseNameHasOwner("   boolean false\n")).toBe(false);
		expect(parseNameHasOwner("")).toBe(false);
		expect(parseNameHasOwner(undefined)).toBe(false);
		expect(parseNameHasOwner("error: no such method")).toBe(false);
	});
	it("makes the tray usable on Linux only with a host, and always on a Mac or Windows", () => {
		expect(trayUsable("linux", true)).toBe(true);
		expect(trayUsable("linux", false)).toBe(false);
		expect(trayUsable("darwin", false)).toBe(true);
		expect(trayUsable("win32", false)).toBe(true);
	});
});
