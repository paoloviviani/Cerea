import { createFileVersionEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fileListing } from "#lib/server/api/v3/officeEditor.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId, publicFile } from "#lib/server/files/apiFiles.ts";
import { saveNewVersion } from "#lib/server/files/newVersion.ts";

export const POST = apiRoute(createFileVersionEndpoint, async ({ locals, params, body }) => {
	const conversation = await ownedConversationId(locals, params.id);
	const saved = await saveNewVersion(locals, conversation, params.fileId, body);
	const [version] = publicFile({
		id: saved.fileId,
		name: saved.version.name,
		currentVersionId: null,
		versions: [saved.version],
	}).versions;
	const record = saved.record ? fileListing(saved.record) : undefined;
	return { ...saved, record, version };
});

export const fallback = apiMethodNotAllowed;
