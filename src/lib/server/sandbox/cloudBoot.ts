import { env } from "$env/dynamic/private";
import { logger } from "$lib/server/logger";
import { SandboxClient } from "./client";
import { retryUntilTrue } from "./backoff";
import { parseCloudSettings, type CloudSettings } from "./cloudConfig";

/**
 * The deployment's cloud-environment manager settings. Read from the process environment only,
 * never through the config manager (an administrator's saved settings must not repoint the chat at
 * another manager). Cloud code uses this and never `sandboxSettings()`; a deployment where both
 * point at one manager simply has two settings that name the same address.
 */
export function cloudSettings(): CloudSettings {
	return parseCloudSettings({
		CLOUD_ENVIRONMENTS: env.CLOUD_ENVIRONMENTS,
		CLOUD_MANAGER_URL: env.CLOUD_MANAGER_URL,
		CLOUD_MANAGER_TOKEN: env.CLOUD_MANAGER_TOKEN,
		CLOUD_MANAGER_TLS_INSECURE: env.CLOUD_MANAGER_TLS_INSECURE,
		SANDBOX_MACHINES_ENABLED: env.SANDBOX_MACHINES_ENABLED,
	});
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
	const { mode, url, token, tlsInsecure } = settings.config;
	if (tlsInsecure) {
		logger.warn(
			`[cloud] TLS verification is off for the manager at ${new URL(url).host}: the token can be read by anyone who can intercept this network`
		);
	}
	const client = new SandboxClient({ url, token, tlsInsecure });
	const report = (h: Awaited<ReturnType<SandboxClient["health"]>>) =>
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
		);
	client
		.health()
		.then(report)
		.catch((err: unknown) => {
			logger.warn(
				{ mode, error: String(err) },
				"[cloud] the manager is configured but not reachable; trying again in the background"
			);
			// The manager usually starts a moment after the chat: keep asking, log the recovery once.
			retryUntilTrue(() => client.health().then((h) => (report(h), true)));
		});
}
