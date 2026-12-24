import { getUsageEndpoint } from "#lib/api/v3/account.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { usageReport } from "#lib/server/usage/report.ts";

export const GET = apiRoute(getUsageEndpoint, async ({ locals }) => {
	const { sections } = await usageReport(locals);
	return {
		sections: sections.map((section) => ({
			...section,
			// The web's report holds 0 for a counter nobody could read: here it has no figure.
			entries: section.entries.map(({ used, ...entry }) =>
				entry.unknown || used === undefined ? entry : { ...entry, used }
			),
		})),
	};
});

export const fallback = apiMethodNotAllowed;
