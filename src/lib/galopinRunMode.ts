/**
 * How a computer's galopin is kept running (`hello.agent.runMode`): a short label and tooltip
 * in the Agents panel, so a user can see whether it is the service, a terminal left open, the
 * Mac app or a container, and what stopping it means. A word this Cerea does not know (from a
 * newer galopin) and an absent one (an older galopin) show nothing.
 */
import type { CodeDeviceView } from "#lib/server/codeDevices.ts";

export const RUN_MODES = ["service", "system_service", "terminal", "mac_app", "docker"] as const;
export type RunMode = (typeof RUN_MODES)[number];

export function knownRunMode(mode: string | null | undefined): RunMode | null {
	return (RUN_MODES as readonly string[]).includes(mode ?? "") ? (mode as RunMode) : null;
}

/** What the panel shows: galopin's words, plus `desktop_app`, which galopin never sends. */
export type DisplayRunMode = RunMode | "desktop_app";

/**
 * A galopin the Cerea desktop app runs reports `terminal` (the app starts `galopin run`) with the
 * upgrade reason `desktop_app`; calling that a terminal would send the user looking for one. A
 * galopin the app once installed as a service gives the same reason but keeps its service label.
 */
export function displayRunMode(
	device: Pick<CodeDeviceView, "agentRunMode" | "agentUpgrade">
): DisplayRunMode | null {
	const mode = knownRunMode(device.agentRunMode);
	return mode === "terminal" && device.agentUpgrade?.reason === "desktop_app"
		? "desktop_app"
		: mode;
}
