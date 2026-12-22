import type { RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { featureFlagsFor } from "#lib/server/featureFlags.ts";

export const GET: RequestHandler = async ({ locals }) =>
	superjsonResponse(await featureFlagsFor(locals));
