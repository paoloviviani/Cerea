/**
 * The Usage & billing tab's one endpoint: every enabled `UsageProvider`'s
 * report, composed (`server/usage/report.ts`).
 *
 * Empty `sections` rather than 404 when nothing is enabled — a deployment
 * with no usage provider at all is not an error, it is the ordinary shape of
 * "no Pystino here" that `billTo.ts` says this app must stay viable under,
 * and the tab itself is already hidden by `FeatureFlags.usageEnabled` for
 * that case. A provider whose *own* dependency fails after it started (the
 * gateway erroring mid-request) reports that as a section `error`, not as a
 * failed request — see `pystinoProvider.ts`.
 */

import type { RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { usageReport } from "#lib/server/usage/report.ts";

export const GET: RequestHandler = async ({ locals }) => {
	requireAuth(locals);

	return superjsonResponse(await usageReport(locals));
};
