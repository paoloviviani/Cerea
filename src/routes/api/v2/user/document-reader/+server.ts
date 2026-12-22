/**
 * A user's default document reader for chat uploads (backlog C97).
 *
 * The reader is a gateway OCR model this user may use; unset follows the
 * deployment's default (the administrator's, on the Knowledge screen). It has
 * its own route rather than riding the settings save: that one rewrites the
 * whole settings document from the client store, and a reader nobody may use
 * must be refused (400) when it is chosen, not when an unrelated setting is
 * saved later.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { authCondition } from "#lib/server/auth.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { documentReaderUpdate, documentReadersFor } from "#lib/server/files/readerChoice.ts";
import { userDocumentReader } from "#lib/server/files/userReader.ts";
import { updateSettings } from "#lib/server/settingsStore.ts";

export const GET: RequestHandler = async ({ locals }) => {
	requireAuth(locals);
	const { readers, deploymentDefault } = await documentReadersFor(locals);
	return json({
		reader_model: (await userDocumentReader(locals))?.model ?? null,
		reader_models: readers.map((model) => model.id),
		reader_default: deploymentDefault,
	});
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	requireAuth(locals);
	const body = (await request.json().catch(() => null)) as { reader_model?: unknown } | null;
	if (!body || (body.reader_model !== null && typeof body.reader_model !== "string")) {
		error(400, "Expected { reader_model: string | null }.");
	}
	const choice = await documentReaderUpdate(locals, body.reader_model);
	await updateSettings(
		authCondition(locals),
		choice.$set
			? {
					$set: { ...choice.$set, updatedAt: new Date() },
					$setOnInsert: { createdAt: new Date() },
				}
			: { $unset: choice.$unset, $set: { updatedAt: new Date() } },
		{ upsert: Boolean(choice.$set) }
	);
	return json({ reader_model: choice.model });
};
