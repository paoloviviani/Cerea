/**
 * Cloud environments (ADR 0130, amended by ADR 0134), as the chat sees the manager that hosts them:
 * its own switch, address and token, independent of the code-execution sandbox (`SANDBOX`).
 *
 * | key                    | meaning                                                              |
 * |------------------------|----------------------------------------------------------------------|
 * | CLOUD_ENVIRONMENTS     | `off` (default), `local` (the manager in this compose) or `remote`     |
 * | CLOUD_MANAGER_URL      | the manager's address; the same as SANDBOX_MANAGER_URL when one manager serves both |
 * | CLOUD_MANAGER_TOKEN    | that manager's service token                                           |
 *
 * Old installs (before ADR 0134) have no CLOUD_ENVIRONMENTS: `SANDBOX_MACHINES_ENABLED=true` with a
 * working SANDBOX manager then means "cloud environments on that same manager", with a deprecation
 * note in the start-up log. Nothing is migrated on disk: the live `.env` keeps working unchanged.
 */
import type { SandboxSettings } from "./config";

export type CloudMode = "off" | "local" | "remote";

export interface CloudConfig {
	mode: Exclude<CloudMode, "off">;
	url: string;
	token: string;
	/** True when the settings came from the pre-ADR-0134 switch (SANDBOX_MACHINES_ENABLED). */
	legacy: boolean;
}

export interface CloudSettings {
	/** What the chat will use: null when cloud environments are off or not fully configured. */
	config: CloudConfig | null;
	mode: CloudMode;
	/** Why the settings disagree, or the deprecation note; shown in the start-up log. */
	problems: string[];
}

type Env = Record<string, string | undefined>;

/** `sandbox` is the already parsed SANDBOX* triple, used only for the legacy fallback. */
export function parseCloudSettings(env: Env, sandbox: SandboxSettings): CloudSettings {
	const raw = (env.CLOUD_ENVIRONMENTS ?? "").trim().toLowerCase();
	const url = (env.CLOUD_MANAGER_URL ?? "").trim().replace(/\/+$/, "");
	const token = (env.CLOUD_MANAGER_TOKEN ?? "").trim();
	const legacySwitch = (env.SANDBOX_MACHINES_ENABLED ?? "").trim().toLowerCase() === "true";
	const problems: string[] = [];

	if (raw === "") {
		if (url || token) {
			problems.push(
				"CLOUD_ENVIRONMENTS is not set but CLOUD_MANAGER_URL or CLOUD_MANAGER_TOKEN is: cloud environments stay off"
			);
		}
		if (legacySwitch) {
			if (!sandbox.config) {
				problems.push(
					"SANDBOX_MACHINES_ENABLED=true needs a working SANDBOX manager, or CLOUD_ENVIRONMENTS with its own manager: cloud environments stay off"
				);
			} else {
				problems.push(
					"SANDBOX_MACHINES_ENABLED=true on the chat is deprecated: using the SANDBOX manager for cloud environments; run ./configure --cloud-environments local to set CLOUD_ENVIRONMENTS"
				);
				return {
					config: { ...sandbox.config, legacy: true },
					mode: sandbox.config.mode,
					problems,
				};
			}
		}
		return { config: null, mode: "off", problems };
	}

	let mode: CloudMode = "off";
	if (raw === "local" || raw === "remote") mode = raw;
	else if (raw !== "off") {
		problems.push(`CLOUD_ENVIRONMENTS='${raw}' is not off, local or remote: treated as off`);
	}
	if (mode === "off") {
		if (url || token) {
			problems.push(
				"CLOUD_ENVIRONMENTS is off but CLOUD_MANAGER_URL or CLOUD_MANAGER_TOKEN is set: cloud environments stay off"
			);
		}
		return { config: null, mode, problems };
	}
	if (!/^https?:\/\/[^\s/]+/.test(url)) {
		problems.push(
			`CLOUD_ENVIRONMENTS=${mode} needs CLOUD_MANAGER_URL (an http(s):// address): cloud environments stay off`
		);
	}
	if (!token) {
		problems.push(
			`CLOUD_ENVIRONMENTS=${mode} needs CLOUD_MANAGER_TOKEN: cloud environments stay off`
		);
	}
	if (problems.length > 0) return { config: null, mode, problems };
	return { config: { mode, url, token, legacy: false }, mode, problems };
}
