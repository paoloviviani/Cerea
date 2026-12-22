/**
 * The apps signed in as the user (ADR 0169). The web interface only: an app's token is refused
 * outside `/api/v3`, so a stolen one cannot list or remove the others.
 */
import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { listAppSignIns } from "#lib/server/appSignIn/store.ts";

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user || locals.appSignIn) error(401, "Login required");
	const rows = await listAppSignIns(locals.user._id);
	return superjsonResponse({
		data: rows.map((row) => ({
			id: row._id.toString(),
			appName: row.appName,
			deviceName: row.deviceName,
			createdAt: row.createdAt,
			lastUsedAt: row.lastUsedAt,
		})),
	});
};
