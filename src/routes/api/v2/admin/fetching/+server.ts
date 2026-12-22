/**
 * How fetching a URL is set up: a status read, administrator only (ADR 0167).
 *
 * There is nothing to choose. A page is read directly first, and the headless
 * renderer is the fallback whenever `PLAYWRIGHT_WS_ENDPOINT` is set. This says
 * whether it is set, whether it answers, and whether the retired
 * `FETCH_BACKEND` is still lying around (its value is never returned).
 *
 * Who may read it is the gateway's answer (`requireAdmin` → `/v1/me`).
 */

import { json, type RequestHandler } from "@sveltejs/kit";
import { requireAdmin } from "#lib/server/admin.ts";
import { rendererConfigured, retiredFetchBackendSet } from "#lib/server/fetching/index.ts";
import { probePlaywrightHealth } from "#lib/server/fetching/playwright.ts";

export const GET: RequestHandler = async ({ locals }) => {
	await requireAdmin(locals);
	const configured = rendererConfigured();
	const playwright = await probePlaywrightHealth();
	return json({
		renderer: { configured, reachable: playwright.reachable, reason: playwright.reason },
		retiredSetting: retiredFetchBackendSet(),
	});
};
