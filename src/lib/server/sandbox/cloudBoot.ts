import { env } from "$env/dynamic/private";
import { logger } from "$lib/server/logger";
import { SandboxClient } from "./client";
import { sandboxSettings } from "./boot";
import { parseCloudSettings, type CloudSettings } from "./cloudConfig";

/**
 * The deployment's cloud-environment manager settings. Read from the process environment only,
 * never through the config manager (an administrator's saved settings must not repoint the chat at
 * another manager). Cloud code uses this and never `sandboxSettings()`; a deployment where both
 * point at one manager simply has two settings that name the same address.
 */
export function cloudSettings(): CloudSettings {
	return parseCloudSettings(
		{
			CLOUD_ENVIRONMENTS: env.CLOUD_ENVIRONMENTS,
			CLOUD_MANAGER_URL: env.CLOUD_MANAGER_URL,
			CLOUD_MANAGER_TOKEN: env.CLOUD_MANAGER_TOKEN,
			SANDBOX_MACHINES_ENABLED: env.SANDBOX_MACHINES_ENABLED,
		},
		sandboxSettings()
	);
}

/** One line at start: `[cloud] off`, or the manager's health. A mix is a warning, never half-on. */
export function logCloudAtBoot(): void {
	const settings = cloudSettings();
	for (const problem of settings.problems)
		logger.warn({ mode: settings.mode }, `[cloud] ${problem}`);
	if (!settings.config) {
		if (settings.problems.length === 0) logger.info("[cloud] off");
		return;
	}
	const { mode, url, token } = settings.config;
	new SandboxClient({ url, token })
		.health()
		.then((h) =>
			logger.info(
				{
					mode,
					runtime: h.runtime ?? null,
					machines: h.machines ?? false,
					version: h.version ?? null,
				},
				h.machines
					? "[cloud] manager healthy"
					: "[cloud] manager healthy but hosted machines are not enabled on it"
			)
		)
		.catch((err: unknown) =>
			logger.warn(
				{ mode, error: String(err) },
				"[cloud] the manager is configured but not reachable"
			)
		);
}
