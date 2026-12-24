/**
 * One read of Tools → Document extraction: the reader picked, the stored result reused, the text
 * kept in the user's history. Both `/api/v2/tools/extract` and `/api/v3/tools/extractions` call it,
 * each with where the bytes came from and its own wording of a refusal.
 */
import { EXTRACT_MAX_SELECTED_PAGES, extractDocumentForUser } from "#lib/server/extractFile.ts";
import { readerModelsFor } from "#lib/server/knowledge/readers.ts";
import { logger } from "#lib/server/logger.ts";
import { parsePages } from "#lib/server/textGeneration/builtinTools/lookDocTool.ts";
import type { ObjectId } from "mongodb";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import {
	addToolRunResult,
	createToolRun,
	normalizeOptions,
	readToolRunResult,
	resultKey,
	toView,
} from "./runs.ts";
import { refused, type RunOutcome, type ToolSource } from "./source.ts";

/** The pages asked for, and the options a result of this read is kept by. */
export function extractionOptions(pages: string | undefined, reader: string | undefined) {
	const parsed = parsePages(pages, EXTRACT_MAX_SELECTED_PAGES);
	if (!parsed.ok) return parsed;
	// The stored result is keyed by what was asked: the reader as picked ("" = the default) and the
	// pages as a sorted list, so "2-3" and "3, 2" are the same read.
	const options = normalizeOptions({
		model: reader,
		pages: parsed.pages ? [...new Set(parsed.pages)].sort((x, y) => x - y).join(",") : "",
	});
	return { ok: true as const, pages: parsed.pages, options };
}

export async function runExtraction(input: {
	userId: OwnerKey;
	token: string | undefined;
	source: ToolSource;
	/** The id a new history entry takes, when the caller needs to find it again. */
	newId?: ObjectId;
	pages?: string;
	reader?: string;
	signal?: AbortSignal;
}): Promise<RunOutcome> {
	const { userId, token, source } = input;
	const { run, bytes, name } = source;
	const parsed = extractionOptions(input.pages, input.reader);
	if (!parsed.ok) {
		return refused(
			400,
			parsed.error.replaceAll("look_doc shows at most", "a read takes at most"),
			"unsupported",
			"pages"
		);
	}
	const reader = input.reader?.trim() ?? "";
	if (reader) {
		const allowed = (await readerModelsFor(token)) ?? [];
		if (!allowed.some((r) => r.id === reader)) {
			return refused(
				400,
				`The document reader "${reader}" is not available to you.`,
				"refused",
				"reader"
			);
		}
	}

	const { options } = parsed;
	if (run) {
		const stored = await readToolRunResult(run, resultKey(options));
		if (stored) {
			return {
				ok: true,
				value: { ...stored.payload, cached: true, filename: run.name, run: toView(run) },
			};
		}
	}

	const read = await extractDocumentForUser({
		token,
		bytes,
		name,
		...(parsed.pages ? { pages: parsed.pages } : {}),
		...(reader ? { readerModel: reader } : {}),
		signal: input.signal,
	});
	if (!read.ok) {
		logger.info({ kind: read.kind, status: read.status }, "tools_extract_failed");
		return {
			ok: false,
			status: read.status,
			error: read.reason,
			kind: read.kind,
			...(read.withheld ? { withheld: read.withheld } : {}),
			...(read.gatewayText ? { gatewayText: true } : {}),
		};
	}
	const payload = {
		text: read.text,
		pages: read.pages,
		mime: read.mime,
		pagesSelected: read.pagesSelected,
		wholeRead: read.wholeRead,
		pagesIgnored: read.pagesIgnored,
		unpaged: read.unpaged,
		readerFallback: read.readerFallback,
		...(read.reader ? { reader: read.reader } : {}),
	};
	let view = null;
	try {
		const kept = run
			? await addToolRunResult(run, { options, producedBy: read.reader, payload })
			: await createToolRun({
					...(input.newId ? { id: input.newId } : {}),
					userId,
					tool: "extraction",
					name,
					mime: read.mime,
					bytes,
					options,
					producedBy: read.reader,
					payload,
				});
		view = toView(kept);
	} catch (err) {
		// The user paid for this: they get the text even when it could not be kept.
		logger.error({ err }, "tools_extract_keep_failed");
	}
	return { ok: true, value: { ...payload, cached: false, filename: name, run: view } };
}
