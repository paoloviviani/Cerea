import type { ObjectId } from "mongodb";
import { exportNativeDocument, exportFailure } from "$lib/server/documents/nativeExport";
import { conversationPictures } from "$lib/server/documents/conversationPictures";

/** Thrown with a message for a person when the file cannot be made (the route answers with `status`). */
export class DocumentExportError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
	}
}

/**
 * HTML comments out of the Markdown, outside code: the editor keeps them as the model wrote them (they
 * are invisible in the page), but a converter takes them for raw HTML and refuses the file.
 */
export function withoutHtmlComments(markdown: string): string {
	const out: string[] = [];
	let chunk: string[] = [];
	let fenced = false;
	const flush = () => {
		out.push(chunk.join("\n").replace(/<!--[\s\S]*?-->/g, ""));
		chunk = [];
	};
	for (const line of markdown.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			if (!fenced) flush();
			fenced = !fenced;
			if (fenced) {
				chunk = [line];
				continue;
			}
			out.push([...chunk, line].join("\n"));
			chunk = [];
			continue;
		}
		chunk.push(line);
	}
	if (fenced) out.push(chunk.join("\n"));
	else flush();
	return out.join("\n");
}

/**
 * The bytes of a document as Word or PDF, through the shared export (`documents/nativeExport.ts`:
 * pictures, formulas, Gotenberg or the document service). Stored pictures are the chat's files.
 */
export async function makeDocumentFile(args: {
	conversationId: ObjectId;
	markdown: string;
	title?: string;
	format: "docx" | "pdf";
	fileStem: string;
	signal?: AbortSignal;
}): Promise<{ bytes: Buffer; contentType: string }> {
	try {
		const made = await exportNativeDocument({
			markdown: withoutHtmlComments(args.markdown),
			title: args.title ?? args.fileStem,
			format: args.format,
			fileStem: args.fileStem,
			resolvePicture: conversationPictures(args.conversationId.toString()),
			signal: args.signal,
		});
		return { bytes: made.bytes, contentType: made.contentType };
	} catch (err) {
		const failure = exportFailure(err);
		if (failure) throw new DocumentExportError(failure.status, failure.message);
		throw err;
	}
}
