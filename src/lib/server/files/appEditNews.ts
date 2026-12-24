/**
 * What the assistant is told when the user saved a new version of a file from their own app
 * (ADR 0169 section 11): the text of an attached file is already in the conversation as it was, so
 * nothing else would say it changed. PDFs saved by an app are the PDF viewer's saves, and are
 * announced by `pendingPdfEditsNote` alone.
 */
import type { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { collections } from "#lib/server/database.ts";
import { downloadDeliverable } from "#lib/server/execution/deliverables.ts";
import { onBranch, type Branch } from "#lib/server/execution/fileVersions.ts";
import { officeExtension } from "#lib/server/euroOffice/kinds.ts";
import { listFileVersions } from "#lib/server/textGeneration/builtinTools/conversationFiles.ts";
import {
	DOC_READ_TOOL_NAME,
	LOOK_DOC_TOOL_NAME,
} from "#lib/server/textGeneration/builtinTools/toolNames.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import { MOUNT_ROOT } from "#lib/utils/execution/protocol.ts";

/** Text files up to these sizes are given whole: no tool is needed to read them. */
export const INLINE_FILE_BYTES = 12_000;
const INLINE_TOTAL_BYTES = 24_000;
const MAX_FILES = 5;

const OFFICE_READERS = ["doc_outline", DOC_READ_TOOL_NAME, "doc_extract", LOOK_DOC_TOOL_NAME];

/** How this turn reads the file's present content, or null when nothing here does. */
function readerOf(name: string, mime: string, tools: ReadonlySet<string> | null) {
	if (officeExtension(name)) {
		const tool = OFFICE_READERS.find((t) => tools?.has(t));
		return tool ? `with ${tool}` : null;
	}
	const path = JSON.stringify(`${MOUNT_ROOT}/${name}`);
	if (mime.startsWith("image/")) {
		return tools?.has("view_image") ? `with view_image, as ${path}` : null;
	}
	return tools?.has("execute_code") ? `in code, at ${path}` : null;
}

/** The text of a small text file, or null for anything else. */
async function inlineText(
	conversationId: ObjectId,
	row: { name: string; mime: string; size: number; sha256: string },
	room: number
): Promise<string | null> {
	if (officeExtension(row.name) || /^image\/(?!svg)/.test(row.mime)) return null;
	if (row.size > Math.min(INLINE_FILE_BYTES, room)) return null;
	// Withheld, or gone: nothing of it is quoted.
	const file = await downloadDeliverable(conversationId, row.sha256).catch(() => undefined);
	if (!file || file.buffer.includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(file.buffer);
	} catch {
		return null;
	}
}

/** A fence longer than any in the text, so the text cannot end it. */
function fenced(text: string) {
	const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
	const fence = "`".repeat(longest + 1);
	return `${fence}\n${text}\n${fence}`;
}

/** The assistant has read this version. Never fails the read: the note would only be repeated. */
export async function markAppEditSeen(
	conversationId: ObjectId,
	name: string,
	sha256: string
): Promise<void> {
	try {
		await collections.codeExecutionOutputs.updateOne(
			{ conversationId, name, sha256, tool: APP_EDIT_TOOL },
			{ $set: { modelSeen: true } }
		);
	} catch (err) {
		logger.warn({ err }, "app_edit_seen_not_recorded");
	}
}

/**
 * The turn's line about files the user saved from their own app, for the files whose current
 * version on this branch is such a save and has not been read. A small text file is quoted, each
 * turn while it is current (the turn's context is not kept in the history). Anything else names
 * the tool of this turn that reads it (`tools`), until it has; with none, it is said once.
 */
export async function pendingAppEditsNote(
	conversationId: ObjectId,
	branch: Branch | undefined,
	tools: ReadonlySet<string> | null
): Promise<string | null> {
	const unseen = (
		await collections.codeExecutionOutputs
			.find({
				conversationId,
				tool: APP_EDIT_TOOL,
				modelSeen: { $ne: true },
				withheld: { $exists: false },
			})
			.sort({ createdAt: -1 })
			.limit(50)
			.toArray()
	).filter((row) => onBranch(row, branch));

	const parts: string[] = [];
	let room = INLINE_TOTAL_BYTES;
	for (const row of unseen) {
		if (parts.length >= MAX_FILES) break;
		const listing = await listFileVersions(conversationId, row.name, branch);
		if (listing?.versions.find((v) => v.current)?.sha256 !== row.sha256) continue;
		const file = `${JSON.stringify(row.name)} (version ${row.version ?? "?"})`;
		const text = await inlineText(conversationId, row, room);
		if (text !== null) {
			room -= row.size;
			parts.push(
				`The user saved a new version of ${file} in their own app. Earlier text of the file is out ` +
					`of date. Its content now:\n${fenced(text)}`
			);
			continue;
		}
		const reader = readerOf(row.name, row.mime, tools);
		if (reader) {
			parts.push(
				`The user saved a new version of ${file} in their own app, and you have not read it. ` +
					`Anything of the file you were given earlier is out of date: read it ${reader} when ` +
					"the question concerns it."
			);
			continue;
		}
		if (row.modelToldUnreadable) continue;
		await collections.codeExecutionOutputs.updateOne(
			{ _id: row._id },
			{ $set: { modelToldUnreadable: true } }
		);
		parts.push(
			`The user saved a new version of ${file} in their own app. You have no tool here that reads ` +
				"it, and anything of the file you already have is out of date: say so if the question " +
				"concerns it."
		);
	}
	return parts.join("\n\n") || null;
}
