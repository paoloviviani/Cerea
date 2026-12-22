import { error, type RequestHandler } from "@sveltejs/kit";
import { resolveModel } from "#lib/server/api/utils/resolveModel.ts";
import { guardAnonymousSettingsRow } from "#lib/server/anonymousSettings.ts";
import { authCondition } from "#lib/server/auth.ts";
import { updateSettings } from "#lib/server/settingsStore.ts";

export const POST: RequestHandler = async ({ params, locals, getClientAddress }) => {
	if (!locals.sessionId) {
		error(401, "Unauthorized");
	}

	await guardAnonymousSettingsRow(locals, getClientAddress);

	const model = await resolveModel(params.namespace ?? "", params.model ?? "");

	await updateSettings(
		authCondition(locals),
		{
			$set: {
				activeModel: model.id,
				updatedAt: new Date(),
			},
			$setOnInsert: {
				createdAt: new Date(),
			},
		},
		{ upsert: true }
	);

	return new Response();
};
