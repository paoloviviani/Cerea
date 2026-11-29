/**
 * The desktop app is the only galopin runtime on a desktop computer. Pure decisions for that,
 * so they are tested without Electron: main.ts acts on each one.
 */

/** The two buttons of the one-time dialogs: the first is the default, the second is Esc's choice. */
export const REMOVE_OR_KEEP = ["Remove it", "Keep it"] as const;

/** Whether a dialog's answer (its button index) is the "Remove it" button. */
export function isRemoveChoice(response: number): boolean {
	return response === 0;
}

/**
 * The one-time dialog about a galopin background service left by the old "Keep galopin running in
 * the background" option: shown when one is installed and the user has not answered it before.
 */
export function serviceNoticeDue(i: { installed: boolean; answered: boolean }): boolean {
	return i.installed && !i.answered;
}

/** What the service dialog's answer means: the service goes, and the start-at-login checkbox (if checked) turns the app's login item on. */
export function serviceChoice(i: { response: number; checked: boolean }): {
	remove: boolean;
	startAtLogin: boolean;
	answer: "removed" | "kept";
} {
	const remove = isRemoveChoice(i.response);
	return { remove, startAtLogin: remove && i.checked, answer: remove ? "removed" : "kept" };
}

/** The text of the service dialog. */
export const SERVICE_DIALOG = {
	message: "A background galopin service is installed on this computer.",
	detail:
		"Cerea now runs galopin itself while it is open (and in the menu bar or system tray when the window is closed). Remove the service?",
	checkbox: "Start Cerea at login instead",
} as const;

/** The one-time dialog about the retired Cerea connector app (a Mac): shown when anything of it is left. */
export function connectorNoticeDue(i: {
	platform: string;
	found: string[];
	answered: boolean;
}): boolean {
	return i.platform === "darwin" && i.found.length > 0 && !i.answered;
}

/** The connector's files that are on this Mac: its LaunchAgent and the app in either Applications folder. */
export function connectorFound(
	home: string,
	exists: (path: string) => boolean
): { plist: string | undefined; apps: string[] } {
	const plistPath = `${home}/Library/LaunchAgents/org.cerea.connector.plist`;
	const apps = [`/Applications/Cerea connector.app`, `${home}/Applications/Cerea connector.app`];
	return {
		plist: exists(plistPath) ? plistPath : undefined,
		apps: apps.filter((a) => exists(a)),
	};
}

/** Whether a `launchctl bootout` failure only says the service was not loaded (nothing to stop). */
export function bootoutNotLoaded(text: string): boolean {
	return /could not find service|no such process|not loaded|boot-out failed: 113/i.test(text);
}

/**
 * Whether the app starts with no window, only the tray icon: when it was opened by the login item
 * (`--hidden`, or macOS's own "opened at login" flag). Without a tray there is no way back to the
 * app, so then the window opens as usual.
 */
export function startsHidden(i: {
	argv: string[];
	wasOpenedAtLogin: boolean;
	hasTray: boolean;
}): boolean {
	return (i.argv.includes("--hidden") || i.wasOpenedAtLogin) && i.hasTray;
}

/**
 * The one-time notice that the window closed into the tray: shown when the window closes into a
 * tray (not when the app quits) and only the first time on this computer.
 */
export function trayNoticeDue(i: { closingIntoTray: boolean; shownBefore: boolean }): boolean {
	return i.closingIntoTray && !i.shownBefore;
}

/**
 * Start at login is turned on when a computer gets paired in this version (a paired transition).
 * Once it was decided (turned on, turned off, or settled at a start), it is the user's.
 */
export function loginDefaultDue(i: { pairedNow: boolean; defaultedBefore: boolean }): boolean {
	return i.pairedNow && !i.defaultedBefore;
}

/**
 * At a start, a computer that was already paired before this rule is settled: its start at login
 * is left as it is (off unless the user chose it), so the pairing default never reaches it later.
 */
export function loginSettledAtStart(i: { paired: boolean; defaultedBefore: boolean }): boolean {
	return i.paired && !i.defaultedBefore;
}

/**
 * The note in the galopin tab when the app has no tray icon: where the window closing leaves the
 * app. Undefined when there is an icon.
 */
export function trayNote(i: {
	platform: string;
	hasTray: boolean;
	noHost: boolean;
}): string | undefined {
	if (i.hasTray) return undefined;
	if (i.platform === "linux" && i.noHost)
		return "This desktop has no system tray, so Cerea has no icon: closing this window quits Cerea.";
	if (i.platform === "darwin")
		return "Cerea could not create its menu-bar icon: closing this window leaves Cerea in the Dock; quit it from the Dock or the app menu.";
	return "Cerea could not create its system-tray icon: closing this window quits Cerea.";
}

/**
 * What "Stop it" came to: the process ended (`gone`), and whether a galopin with the same command
 * line is running again afterwards (a KeepAlive or a service restarted it).
 */
export function stopOutcome(i: {
	gone: boolean;
	restarted: boolean;
}): "stopped" | "restarted" | "still-running" {
	if (!i.gone) return "still-running";
	return i.restarted ? "restarted" : "stopped";
}

/** The text that "Stop it" reports for an outcome. */
export function stopMessage(outcome: "stopped" | "restarted" | "still-running"): string {
	switch (outcome) {
		case "stopped":
			return "Stopped.";
		case "restarted":
			return "It was restarted by a background service, so it is running again. Cerea did not start its own galopin.";
		case "still-running":
			return "It did not stop; nothing else was changed.";
	}
}

/** The notice's text: where the icon is on this platform. */
export function trayNoticeText(platform: string): { title: string; body: string } {
	const where = platform === "darwin" ? "menu bar" : "system tray";
	return {
		title: "Cerea",
		body: `Cerea is still running in the ${where}; quit it from the icon.`,
	};
}
