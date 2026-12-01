import type { EnvironmentView } from "$lib/types/CloudEnvironment";

/** The four steps a new (or restarted) cloud environment goes through, in order. */
export const CLOUD_STEPS = ["creating", "starting", "pairing", "ready"] as const;
export type CloudStep = (typeof CLOUD_STEPS)[number];

/**
 * Where an environment is on the way to ready. `creating` is the request still waiting on the
 * server (no environment row to read yet, or the manager has not answered); `starting` is the
 * container running but galopin not yet connected (no machine row); `pairing` is galopin
 * connected and the server finishing its pairing (the one-time code is swapped out within
 * seconds). Only meaningful for an environment that is on its way up.
 */
export function cloudStep(env: Pick<EnvironmentView, "state" | "machine" | "deviceId">): CloudStep {
	if (env.state === "ready") return "ready";
	if (env.deviceId) return "pairing";
	if (!env.machine || env.machine.state !== "running") return "creating";
	return "starting";
}

/** MB as the panel writes sizes: 512 MB, 1.2 GB. */
export function formatMb(mb: number): string {
	return mb >= 1024 ? `${(mb / 1024).toFixed(mb >= 10 * 1024 ? 0 : 1)} GB` : `${Math.round(mb)} MB`;
}
