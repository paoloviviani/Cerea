/**
 * The words of the desktop app's tray (menu-bar) icon. Pure, so the wording is tested without
 * Electron: main.ts builds the menu from these and rebuilds it only when they change.
 */

export const TRAY_OPEN = "Open Cerea";
export const TRAY_QUIT = "Quit Cerea";

export interface TrayInput {
	/** The active profile's name, or none when no server is set up yet. */
	profile?: string;
	/** The active profile's server name, when it has one. */
	server?: string;
	/** galopin is running for the active profile. */
	running: boolean;
	/** This computer is paired with the active profile's server. */
	paired: boolean;
	/** The PID of another galopin running on this computer (a terminal or a service), if any. */
	other?: number;
}

export interface TrayLabels {
	tooltip: string;
	/** The disabled first line of the menu. */
	status: string;
}

export function trayLabels(t: TrayInput): TrayLabels {
	if (!t.profile) return { tooltip: "Cerea", status: "No server yet" };
	const status =
		t.other !== undefined
			? `Another galopin is running (PID ${t.other}, started from a terminal or a service)`
			: t.running && t.paired
				? `Connected to ${t.server || t.profile}`
				: "galopin is not running";
	return { tooltip: `Cerea: ${t.profile}`, status };
}
