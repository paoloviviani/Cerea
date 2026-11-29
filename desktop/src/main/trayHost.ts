/**
 * Whether this desktop can show a tray icon at all. On Linux, Electron's tray is a StatusNotifier
 * item: with no StatusNotifierWatcher on the session bus (GNOME without the AppIndicator extension)
 * `new Tray()` does not throw but the icon never shows, so the app checks the bus first.
 */
import { execFile } from "node:child_process";

/** dbus-send's reply to NameHasOwner: `boolean true` when the name has an owner. Anything else is no. */
export function parseNameHasOwner(stdout: string | undefined): boolean {
	return !!stdout && /^\s*boolean\s+true\s*$/m.test(stdout);
}

/** Whether a tray host is on the session bus: a StatusNotifierWatcher owns its name. */
export function hasTrayHost(stdout: string | undefined): boolean {
	return parseNameHasOwner(stdout);
}

/** The tray can be used: on Linux only with a tray host; on a Mac and Windows the system always has one. */
export function trayUsable(platform: string, host: boolean): boolean {
	return platform === "linux" ? host : true;
}

/** Asks the session bus (no shell; 2 s at most). Missing dbus-send, an error or "false" is no host. */
export function statusNotifierOnBus(): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(
			"dbus-send",
			[
				"--session",
				"--print-reply",
				"--dest=org.freedesktop.DBus",
				"/org/freedesktop/DBus",
				"org.freedesktop.DBus.NameHasOwner",
				"string:org.kde.StatusNotifierWatcher",
			],
			{ timeout: 2000 },
			(err, stdout) => resolve(!err && hasTrayHost(String(stdout)))
		);
	});
}
