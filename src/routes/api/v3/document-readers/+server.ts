import { listDocumentReadersEndpoint } from "#lib/api/v3/billing.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { documentReadersFor } from "#lib/server/files/readerChoice.ts";

export const GET = apiRoute(listDocumentReadersEndpoint, async ({ locals, query }) => {
	const { readers, deploymentDefault } = await documentReadersFor(locals);
	const items = readers.map(({ id }) => ({ id, isDefault: id === deploymentDefault }));
	return pageOfArray("document-readers", items, (reader) => reader.id, query);
});

export const fallback = apiMethodNotAllowed;
