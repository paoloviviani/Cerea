/**
 * Cloud environments (ADR 0130), as the chat sees them: the deployment switches and where the
 * enrolled container finds Cerea and the gateway.
 *
 * | key                        | meaning                                                              |
 * |----------------------------|----------------------------------------------------------------------|
 * | CLOUD_ENVIRONMENTS         | the operator's switch: off (default), local or remote; with CLOUD_MANAGER_URL and _TOKEN (sandbox/cloudConfig.ts) |
 * | SANDBOX_MACHINES_PER_USER  | environments one user may have (default 3); the manager enforces it too |
 * | CLOUD_ENVIRONMENTS_ENABLED | the administrator's switch, saved in the chat's config: `false` turns it off |
 * | CLOUD_ENV_CEREA_URL        | Cerea's address as the container reaches it (default PUBLIC_ORIGIN)    |
 * | CLOUD_ENV_GATEWAY_URL      | the gateway's address as the container reaches it                      |
 *
 * The operator's variables are read from the process environment only, like the sandbox settings:
 * an administrator's saved settings can turn the feature off but never on, and can never repoint
 * the manager or the addresses a container is told.
 */
import { base } from "#lib/utils/base.ts";
import { config } from "#lib/server/config.ts";
import { cloudSettings } from "#lib/server/sandbox/cloudBoot.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** The operator's switch: `CLOUD_ENVIRONMENTS` local or remote with a manager address and token (or the pre-0134 SANDBOX_MACHINES_ENABLED on a working SANDBOX manager). */
export function machinesDeployed(): boolean {
	return !!cloudSettings().config;
}

/** The administrator's switch. On unless exactly `false` is saved. */
export function adminAllowsCloudEnvironments(): boolean {
	return (config.getSaved("CLOUD_ENVIRONMENTS_ENABLED") ?? "") !== "false";
}

/** Both switches: the deployment has hosted machines and the administrator has not turned them off. */
export function cloudEnvironmentsEnabled(): boolean {
	return machinesDeployed() && adminAllowsCloudEnvironments();
}

/** Why cloud environments are off for this deployment, or null. */
export function cloudEnvironmentsOffReason(): "not_deployed" | "admin_off" | null {
	if (!machinesDeployed()) return "not_deployed";
	if (!adminAllowsCloudEnvironments()) return "admin_off";
	return null;
}

function trimUrl(raw: string | undefined): string {
	return (raw ?? "").trim().replace(/\/+$/, "");
}

/** Cerea's address for a container, with the app's base path: what `galopin cloud-enroll --cerea` takes. */
export function cloudCereaUrl(): string {
	const origin = trimUrl(appConfig.CLOUD_ENV_CEREA_URL) || trimUrl(appConfig.PUBLIC_ORIGIN);
	return origin ? `${origin}${base}` : "";
}

/** The gateway's /v1 base for a container, or "" when none is configured. */
export function cloudGatewayUrl(): string {
	const raw =
		trimUrl(appConfig.CLOUD_ENV_GATEWAY_URL) ||
		trimUrl(appConfig.CODE_GATEWAY_ORIGIN) ||
		trimUrl(appConfig.OPENAI_BASE_URL);
	if (!raw) return "";
	return /\/v1$/.test(raw) ? raw : `${raw}/v1`;
}

/** Environments one user may have: `SANDBOX_MACHINES_PER_USER`, default 3, a whole number from 1. */
export function cloudEnvironmentsPerUser(): number {
	const n = Number((appConfig.SANDBOX_MACHINES_PER_USER ?? "").trim());
	return Number.isInteger(n) && n >= 1 ? n : 3;
}
