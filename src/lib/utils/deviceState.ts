/**
 * The state a computer's dot shows, in the Computers tree and on the Computers page. A cloud
 * environment's is its own (the machine link can outlive a stopped container for a moment, and
 * says nothing of one that is coming up).
 */
import type { CodeDeviceView } from "#lib/codeApi.ts";
import type { EnvironmentView } from "#lib/types/CloudEnvironment.ts";

export type DeviceState = "online" | "offline" | "starting" | "failed" | "expired";

export function deviceState(
	device: CodeDeviceView,
	cloudEnv: EnvironmentView | undefined
): DeviceState {
	if (cloudEnv) {
		if (cloudEnv.state === "ready") return "online";
		if (cloudEnv.state === "starting" || cloudEnv.state === "failed") return cloudEnv.state;
		return "offline";
	}
	if (device.credentialState === "expired") return "expired";
	return device.online !== false ? "online" : "offline";
}

export const DEVICE_DOT: Record<DeviceState, string> = {
	online: "bg-ok",
	offline: "border border-line-strong",
	starting: "animate-pulse bg-warn",
	failed: "bg-danger",
	expired: "bg-danger",
};
