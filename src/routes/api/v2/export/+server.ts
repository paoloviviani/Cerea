import { error, type RequestHandler } from "@sveltejs/kit";
import { exportRefusal, exportZip } from "#lib/server/export/userData.ts";

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) {
		error(401, "Not logged in");
	}
	const signedIn = locals as App.Locals & { user: NonNullable<App.Locals["user"]> };

	const refusal = await exportRefusal(signedIn, locals.isAdmin);
	if (refusal) error(refusal.status, refusal.message);

	// @ts-expect-error - zipfile.outputStream is not typed correctly
	return new Response(await exportZip(signedIn), {
		headers: {
			"Content-Type": "application/zip",
			"Content-Disposition": 'attachment; filename="export.zip"',
		},
	});
};
