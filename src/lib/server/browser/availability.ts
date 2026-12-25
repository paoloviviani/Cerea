/**
 * Which of a user's computers can open the browser (Open browser, ADR 0144): the user's own machines
 * that are online and offer the managed Playwright browser (`cerea-playwright`, state `ready`).
 *
 * Resolved by the caller, never by the model: it reads the device rows and each online machine's
 * server list (`serversOf`, bounded and cached), and never throws. Only the caller's own paired
 * devices, ever.
 */

import type { ObjectId } from "mongodb";
import { isMachineOnline } from "#lib/server/code/machines.ts";
import { localConnectorsAccessFor, localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { logger } from "#lib/server/logger.ts";
import { localDevicesOf, serversOf } from "#lib/server/mcp/local.ts";
import { PLAYWRIGHT_BROWSER_SERVER } from "./contract";
import { browserEnabled } from "./settings";

/**
 * What galopin's entry says of itself when the browser runs with no window. Only a galopin not yet
 * updated writes it: the server is upgraded before the computers.
 */
export const HEADLESS_MARKER = "runs without a window";

export interface BrowseMachine {
	id: string;
	name: string;
	/** The browser has no window (a galopin not yet updated): a page opened there would be invisible. */
	headless?: boolean;
}

export async function browseMachinesFor(
	locals: Pick<App.Locals, "user" | "token" | "sessionId"> | undefined,
	options: { userId?: ObjectId } = {}
): Promise<BrowseMachine[]> {
	const userId = options.userId ?? locals?.user?._id;
	if (!userId || !browserEnabled() || !localConnectorsEnabled()) return [];
	try {
		if (locals && (await localConnectorsAccessFor(locals as App.Locals)) !== "ok") return [];
		const devices = (await localDevicesOf(userId)).filter((d) => isMachineOnline(d._id.toString()));
		const lists = await Promise.all(devices.map((device) => serversOf(device)));
		const machines: BrowseMachine[] = [];
		devices.forEach((device, i) => {
			const browser = lists[i].servers.find((s) => s.name === PLAYWRIGHT_BROWSER_SERVER);
			if (browser && browser.state === "ready" && lists[i].live) {
				machines.push({
					id: device._id.toString(),
					name: device.name,
					...(browser.description?.includes(HEADLESS_MARKER) ? { headless: true } : {}),
				});
			}
		});
		return machines;
	} catch (err) {
		logger.info({ err: String(err) }, "browse_machines_unavailable");
		return [];
	}
}
