import type { ObjectId } from "mongodb";
import { base } from "$app/paths";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import {
	addProjectDocument,
	deleteProjectDocument,
	DuplicateProjectDocumentError,
	ProjectDocumentError,
	listProjectDocuments,
	projectDocumentChars,
} from "$lib/server/projectDocuments";
import { MessageUpdateType } from "$lib/types/MessageUpdate";
import { PROJECT_DOCUMENTS_MAX_CHARS, PROJECT_DOCUMENTS_MAX_COUNT } from "$lib/types/Memory";
import type { ProjectDocument } from "$lib/types/ProjectDocument";
import { findConversationFile, branchOfCall } from "./conversationFiles";
import { REMEMBER_FOR_PROJECT_TOOL_NAME } from "./memoryTool";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";

export const ADD_PROJECT_FILE_TOOL_NAME = "add_project_file";
export const REPLACE_PROJECT_FILE_TOOL_NAME = "replace_project_file";
export const LIST_PROJECT_FILES_TOOL_NAME = "list_project_files";

/** The longest name a file gets; the page shows it on one line. */
const NAME_MAX_CHARS = 120;

/**
 * Writing to a project's files from a project chat.
 *
 * ## What these write
 *
 * The project's **files** (the page's "Project files", `$lib/server/projectDocuments`): documents
 * every chat in the project reads in full, shared by every member. Not a knowledge base: those
 * are searched, belong to one user and only that user changes them. So the tools go through
 * `addProjectDocument`, the function the page's upload uses: same reader, same limits (50 files,
 * 100,000 characters, 30 MB), same refusal of a second copy, same cleanup.
 *
 * ## Permission
 *
 * Mirrors project memory, and for the same reason (see `memoryTool.ts`): no approval card, because
 * the write is shown in the transcript as it happens with a Remove button, and an approval card
 * per file would teach users to dismiss cards. The caller offers these only to a member of the
 * project (`projectForMember`, re-checked each turn) with knowledge on. A project has no viewer
 * role: everyone who can see it can add and remove files and notes, and the page says so.
 *
 * ## Replace is narrower than add
 *
 * The assistant replaces only a file the assistant wrote. A file a member uploaded is theirs: the
 * model is told to add a new file under another name or to ask them.
 */
const DOCTRINE =
	"PROJECT FILES: This conversation belongs to a project. Its files are documents every member's " +
	"chats in the project read in full, on every message. " +
	`Call ${ADD_PROJECT_FILE_TOOL_NAME} only when the user asks you to keep something in the project ` +
	"(a summary, a decision record, a reference text, or a file from this conversation) or you offered " +
	"and they agreed. Never add a file on your own. Say what you are about to add if it is not obvious. " +
	`Use ${REPLACE_PROJECT_FILE_TOOL_NAME} to update a file you added earlier instead of adding a second copy. ` +
	`Use ${LIST_PROJECT_FILES_TOOL_NAME} to see what is already there before adding. ` +
	`Short facts about the work (a convention, a decision and its reason) belong in project memory (` +
	`${REMEMBER_FOR_PROJECT_TOOL_NAME}); project files are for documents and longer text. Every file costs every ` +
	"message in the project, so keep each one short and to the point, and never put in secrets, " +
	"credentials, or anything the members should not all read. Do not copy content from outside sources " +
	"into a file unless the user asked you to. Tell the user what you added by its name; do not repeat the text.";

function fileError(message: string): BuiltinToolResult {
	return { error: message };
}

/** `Notes` -> `Notes.md`; a name with an extension is left; path parts are dropped. */
export function normalizeFileName(raw: string, fallbackExtension: string): string {
	const last = raw.split(/[\\/]/).pop() ?? "";
	// eslint-disable-next-line no-control-regex
	const cleaned = last.replace(/[\u0000-\u001f]/g, "").trim();
	const name = /\.[A-Za-z0-9]{1,8}$/.test(cleaned) ? cleaned : `${cleaned}${fallbackExtension}`;
	return name.length > NAME_MAX_CHARS
		? `${name.slice(0, NAME_MAX_CHARS - fallbackExtension.length - 1)}…${fallbackExtension}`
		: name;
}

function extensionOf(name: string): string {
	return /\.[A-Za-z0-9]{1,8}$/.exec(name)?.[0] ?? "";
}

function linkTo(projectId: ObjectId): string {
	return `${base}/projects/${projectId.toString()}?tab=settings#project-level-2`;
}

async function budgetLine(projectId: ObjectId): Promise<string> {
	const [used, count] = await Promise.all([
		projectDocumentChars(projectId),
		collections.projectDocuments.countDocuments({ projectId }),
	]);
	return (
		`The project's files now hold ${used.toLocaleString("en-US")} of ` +
		`${PROJECT_DOCUMENTS_MAX_CHARS.toLocaleString("en-US")} characters, ` +
		`${count} of ${PROJECT_DOCUMENTS_MAX_COUNT} files.`
	);
}

type Source = { ok: true; file: File } | { ok: false; error: string };

/** The bytes to store: the model's text, or a file of this conversation. */
async function sourceOf(
	args: Record<string, unknown>,
	ctx: BuiltinToolContext,
	requireName: boolean
): Promise<Source> {
	const text = typeof args.text === "string" ? args.text : undefined;
	const from = typeof args.from_file === "string" ? args.from_file.trim() : "";
	const given = typeof args.name === "string" ? args.name.trim() : "";
	if ((text === undefined || text.trim() === "") === (from === "")) {
		return {
			ok: false,
			error:
				"Give exactly one of `text` (what to write) or `from_file` (a file of this conversation).",
		};
	}
	if (text !== undefined && text.trim() !== "") {
		if (!given)
			return { ok: false, error: 'Give the file a `name`, such as "Decision record.md".' };
		return {
			ok: true,
			file: new File([text], normalizeFileName(given, ".md"), { type: "text/markdown" }),
		};
	}
	if (!ctx.conversationId)
		return { ok: false, error: "There is no conversation to take a file from." };
	const found = await findConversationFile(ctx.conversationId, from, {
		branch: await branchOfCall(ctx),
	});
	if (!found.ok) return { ok: false, error: found.error };
	if (requireName && !given) return { ok: false, error: "Give the file a `name`." };
	const name = given
		? normalizeFileName(given, extensionOf(found.name))
		: normalizeFileName(found.name, "");
	return {
		ok: true,
		file: new File([new Uint8Array(found.bytes)], name, { type: found.mime ?? "" }),
	};
}

function sourceProperties(verb: string) {
	return {
		name: {
			type: "string",
			maxLength: NAME_MAX_CHARS,
			description: `The file's name as members see it in the project, for example "Decision record.md". ${verb}`,
		},
		text: {
			type: "string",
			description: "The text to keep, in Markdown. Use this or `from_file`, not both.",
		},
		from_file: {
			type: "string",
			description:
				"The name of an attachment or of a file made in this conversation (a document you created, " +
				"a file from code). Use this or `text`, not both. For an artifact, read it and pass its text.",
		},
	};
}

export function createProjectFilesBuiltins(params: {
	projectId: ObjectId;
	/** The caller's gateway token: reading a document is billed to them, as on the page. */
	token?: string;
}): BuiltinTool[] {
	const { projectId, token } = params;
	const unavailable =
		"Project files are only available to a signed-in user. Continue without them.";

	const add: BuiltinTool = {
		name: ADD_PROJECT_FILE_TOOL_NAME,
		preprompt: DOCTRINE,
		definition: {
			type: "function" as const,
			function: {
				name: ADD_PROJECT_FILE_TOOL_NAME,
				description:
					"Add a file to this project's files: text you write (a note, a summary, a decision record) or a file " +
					"from this conversation. Every member of the project sees it, and every chat in the project reads it " +
					"in full from then on. Use it only when the user asks to keep something in the project. Short facts " +
					"belong in project memory instead.",
				parameters: {
					type: "object",
					properties: sourceProperties("Needed with `text`; optional with `from_file`."),
					required: [],
				},
			},
		},
		async execute(args, ctx) {
			if (!ctx.userId) return fileError(unavailable);
			const source = await sourceOf(args, ctx, false);
			if (!source.ok) return fileError(source.error);
			const { file } = source;
			try {
				const sameName = (await listProjectDocuments(projectId)).find(
					(doc) => doc.name === file.name
				);
				if (sameName) {
					return fileError(
						sameName.origin
							? `The project already has a file named "${file.name}". Use ${REPLACE_PROJECT_FILE_TOOL_NAME} to update it, or choose another name.`
							: `The project already has a file named "${file.name}" that a member added. Choose another name.`
					);
				}
				const row = await addProjectDocument({
					projectId,
					file,
					userId: ctx.userId,
					token,
					...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
				});
				if (row.status === "failed") {
					await deleteProjectDocument(projectId, row._id);
					return fileError(
						`${file.name} could not be read, so it was not added: ${row.failure?.reason ?? "no text was found"}.`
					);
				}
				return stored("added", row, ctx, projectId, await budgetLine(projectId));
			} catch (err) {
				return refusal(err, file.name);
			}
		},
	};

	const replace: BuiltinTool = {
		name: REPLACE_PROJECT_FILE_TOOL_NAME,
		definition: {
			type: "function" as const,
			function: {
				name: REPLACE_PROJECT_FILE_TOOL_NAME,
				description:
					"Replace a file you added to this project earlier with new text or a newer file. Only files the " +
					"assistant added can be replaced; the old content is gone afterwards. Every member sees the new content.",
				parameters: {
					type: "object",
					properties: sourceProperties("Must match the file you are replacing."),
					required: ["name"],
				},
			},
		},
		async execute(args, ctx) {
			if (!ctx.userId) return fileError(unavailable);
			const wanted = typeof args.name === "string" ? args.name.trim() : "";
			if (!wanted) return fileError("Give the `name` of the file to replace.");
			const rows = await listProjectDocuments(projectId);
			const asGiven = normalizeFileName(wanted, ".md");
			const target = rows.find((doc) => doc.name === wanted || doc.name === asGiven);
			if (!target) {
				return fileError(
					`The project has no file named "${wanted}". ${namesLine(rows)} Use ${ADD_PROJECT_FILE_TOOL_NAME} to add a new one.`
				);
			}
			if (!target.origin) {
				return fileError(
					`"${target.name}" was added by a member, not by the assistant, so it cannot be replaced from a chat. ` +
						"Add the new version under another name, or ask the member to replace it on the project page."
				);
			}
			const source = await sourceOf({ ...args, name: target.name }, ctx, true);
			if (!source.ok) return fileError(source.error);
			try {
				const row = await addProjectDocument({
					projectId,
					file: source.file,
					userId: ctx.userId,
					token,
					...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
					replace: target._id,
				});
				return stored("replaced", row, ctx, projectId, await budgetLine(projectId));
			} catch (err) {
				if (err instanceof DuplicateProjectDocumentError && err.existing._id.equals(target._id)) {
					return {
						resultText: `"${target.name}" already has exactly this content; nothing changed.`,
					};
				}
				return refusal(err, target.name);
			}
		},
	};

	const list: BuiltinTool = {
		name: LIST_PROJECT_FILES_TOOL_NAME,
		definition: {
			type: "function" as const,
			function: {
				name: LIST_PROJECT_FILES_TOOL_NAME,
				description:
					"List the files this project already has (name, size, who added it), and how much room is left. " +
					"Use it before adding a file, or to find the name of one to replace.",
				parameters: { type: "object", properties: {}, required: [] },
			},
		},
		async execute(_args, ctx) {
			if (!ctx.userId) return fileError(unavailable);
			const rows = await listProjectDocuments(projectId);
			if (rows.length === 0)
				return { resultText: `The project has no files yet. ${await budgetLine(projectId)}` };
			const lines = rows.map(
				(doc) =>
					`- ${doc.name}: ${doc.status === "ready" ? `${doc.chars.toLocaleString("en-US")} characters` : "could not be read"}, ` +
					(doc.origin ? "added by the assistant (can be replaced)" : "added by a member")
			);
			return { resultText: `${lines.join("\n")}\n${await budgetLine(projectId)}` };
		},
	};

	return [add, replace, list];
}

function namesLine(rows: ProjectDocument[]): string {
	return rows.length === 0
		? "It has no files."
		: `Its files: ${rows.map((doc) => `"${doc.name}"`).join(", ")}.`;
}

function stored(
	kind: "added" | "replaced",
	row: ProjectDocument,
	ctx: BuiltinToolContext,
	projectId: ObjectId,
	budget: string
): BuiltinToolResult {
	return {
		resultText:
			`${kind === "added" ? "Added" : "Replaced"} the project file "${row.name}" ` +
			`(${row.chars.toLocaleString("en-US")} characters). Every member of the project can see it, and every chat ` +
			`in the project reads it in full from now on. Link: ${linkTo(projectId)}\n${budget}`,
		extraUpdates: [
			{
				type: MessageUpdateType.Memory as const,
				uuid: ctx.uuid,
				action: kind === "added" ? ("file_added" as const) : ("file_replaced" as const),
				text: row.name,
				documentId: row._id.toString(),
				scope: "project" as const,
				projectId: projectId.toString(),
			},
		],
	};
}

function refusal(err: unknown, name: string): BuiltinToolResult {
	if (err instanceof DuplicateProjectDocumentError) {
		return {
			resultText: `The project already has this content as "${err.existing.name}"; nothing was added.`,
		};
	}
	if (err instanceof ProjectDocumentError) return fileError(err.message);
	logger.error({ err, name }, "project_file_tool_failed");
	throw err;
}
