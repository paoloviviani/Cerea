/**
 * The desktop app is the only galopin runtime on a desktop computer. Pure decisions for that,
 * so they are tested without Electron: main.ts acts on each one.
 */

/**
 * At startup a galopin service the app finds installed (a LaunchAgent or a systemd user unit left
 * by the old "Keep galopin running in the background" option) is removed once. Whether it was
 * installed by hand is not told apart: on a desktop, galopin runs only inside the app.
 */
export function removesBackgroundService(installed: boolean): boolean {
	return installed;
}

/**
 * The one-time notice that the window closed into the tray: shown when the window closes into a
 * tray (not when the app quits) and only the first time on this computer.
 */
export function trayNoticeDue(i: { closingIntoTray: boolean; shownBefore: boolean }): boolean {
	return i.closingIntoTray && !i.shownBefore;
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
 * Start at login is turned on once, when a computer gets paired (and at a start for a computer that
 * was paired before this rule). After that it is the user's: a later "off" is respected.
 */
export function loginDefaultDue(i: { paired: boolean; defaultedBefore: boolean }): boolean {
	return i.paired && !i.defaultedBefore;
}

/** The notice's text: where the icon is on this platform. */
export function trayNoticeText(platform: string): { title: string; body: string } {
	const where = platform === "darwin" ? "menu bar" : "system tray";
	return {
		title: "Cerea",
		body: `Cerea is still running in the ${where}; quit it from the icon.`,
	};
}
