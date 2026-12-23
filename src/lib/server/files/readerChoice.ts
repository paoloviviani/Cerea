/**
 * The document readers a user may choose between, and checking a choice: for
 * `/api/v2/user/document-reader` and `/api/v3`.
 */
import { error } from "@sveltejs/kit";

export async function documentReadersFor(locals: App.Locals) {
	const { readerModelsFor } = await import("#lib/server/knowledge/readers.ts");
	const { resolveExtractorModel } = await import("#lib/server/files/extractDocument.ts");
	const models = await readerModelsFor(locals.token);
	return {
		readers: models ?? [],
		deploymentDefault: locals.token
			? await resolveExtractorModel(locals.token).catch(() => null)
			: null,
	};
}

/** The settings update for a chosen reader, null for none. A reader the user may not use is a 400. */
export async function documentReaderUpdate(locals: App.Locals, requested: unknown) {
	const { validateReader, KnowledgeError } = await import("#lib/server/knowledge/service.ts");
	try {
		const reader = await validateReader(requested, locals.token);
		return reader
			? {
					model: reader.model,
					$set: { documentReader: reader.model, documentReaderLocal: reader.local },
				}
			: { model: null, $unset: { documentReader: "" as const, documentReaderLocal: "" as const } };
	} catch (err) {
		if (err instanceof KnowledgeError) error(err.status, err.message);
		throw err;
	}
}
