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
 * `SANDBOX_MACHINES_ENABLED` is the manager's own variable and means nothing to the chat (ADR 0134
 * dropped it as the chat's switch, the day after it shipped): set without CLOUD_ENVIRONMENTS it only
 * produces a warning at start, and cloud environments stay off.
 */
export type CloudMode = "off" | "local" | "remote";

export interface CloudConfig {
	mode: Exclude<CloudMode, "off">;
	url: string;
	token: string;
}

export interface CloudSettings {
	/** What the chat will use: null when cloud environments are off or not fully configured. */
	config: CloudConfig | null;
	mode: CloudMode;
	/** Why the settings disagree, or the deprecation note; shown in the start-up log. */
	problems: string[];
}

type Env = Record<string, string | undefined>;

export function parseCloudSettings(env: Env): CloudSettings {
	const raw = (env.CLOUD_ENVIRONMENTS ?? "").trim().toLowerCase();
	const url = (env.CLOUD_MANAGER_URL ?? "").trim().replace(/\/+$/, "");
	const token = (env.CLOUD_MANAGER_TOKEN ?? "").trim();
	const retired = (env.SANDBOX_MACHINES_ENABLED ?? "").trim().toLowerCase() === "true";
	const problems: string[] = [];

	if (raw === "") {
		if (url || token) {
			problems.push(
				"CLOUD_ENVIRONMENTS is not set but CLOUD_MANAGER_URL or CLOUD_MANAGER_TOKEN is: cloud environments stay off"
			);
		}
		if (retired) {
			problems.push(
				"SANDBOX_MACHINES_ENABLED is no longer read by the chat (it is the manager's own switch): cloud environments stay off. Run ./configure --cloud-environments local (or set CLOUD_ENVIRONMENTS, CLOUD_MANAGER_URL and CLOUD_MANAGER_TOKEN)"
			);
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
	return { config: { mode, url, token }, mode, problems };
}
