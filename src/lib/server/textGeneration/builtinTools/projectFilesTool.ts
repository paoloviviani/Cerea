import { ObjectId } from "mongodb";
import { base } from "$app/paths";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import {
	addProjectFile,
	DuplicateProjectFileError,
	listProjectFileRows,
	mayManageFile,
	pinnedChars,
	ProjectFileError,
	removeProjectFile,
} from "$lib/server/projectFiles";
import { MessageUpdateType } from "$lib/types/MessageUpdate";
import {
	PROJECT_DOCUMENTS_MAX_CHARS,
	PROJECT_FILES_MAX_COUNT,
	PROJECT_FILE_MAX_MB,
} from "$lib/types/Memory";
import type { Project } from "$lib/types/Project";
import type { KnowledgeDocument } from "$lib/types/VectorStore";
import { findConversationFile, branchOfCall } from "./conversationFiles";
import { REMEMBER_FOR_PROJECT_TOOL_NAME } from "./memoryTool";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";

export const ADD_PROJECT_FILE_TOOL_NAME = "add_project_file";
export const REPLACE_PROJECT_FILE_TOOL_NAME = "replace_project_file";
export const LIST_PROJECT_FILES_TOOL_NAME = "list_project_files";

/** The longest name a file gets; the page shows it on one line. */
const NAME_MAX_CHARS = 120;

/** How long a write waits for the file to be read and indexed before it answers. */
export const settleWait = { timeoutMs: 90_000 };
const SETTLE_POLL_MS = 250;

/**
 * Writing to a project's files from a project chat (ADR 0137, step 6).
 *
 * ## What these write
 *
 * The project's **space** ("Project files", `$lib/server/projectFiles`): one searchable
 * collection per project, owned by the project's owner and read as them for every member.
 * A file the assistant adds is indexed and found by search like one a member uploads; the
 * assistant **never pins** (pinning sends the whole text on every message, a cost the members
 * decide on). The tools go through `addProjectFile`, the function the page's upload uses: same
 * reader, same limits (200 files, 20 MB each), same refusal of a second copy, and the reading
 * and embedding are billed to the member whose chat it is, as for a file they add.
 *
 * ## Permission
 *
 * Mirrors project notes (`memoryTool.ts`): no approval card, because the write is shown in the
 * transcript as it happens with a Remove button, and a card per file would teach users to
 * dismiss cards. The caller offers the tools only to a member of the project (`projectForFiles`,
 * re-checked each turn) with knowledge on. The row records `origin: "assistant"` and
 * `addedByUserId` = the member whose chat it was, so the removal rule is the page's: that
 * member and the project's owner.
 *
 * ## Replace is narrower than add
 *
 * The assistant replaces only a file the assistant wrote, and only one this person may remove
 * (replacing is removing and adding). A member's upload is theirs: the model is told to add the
 * new version under another name, or to ask them. The new file is stored and read first; the
 * old one goes only once the new one is indexed, so a file that cannot be read changes nothing.
 */
const DOCTRINE =
	"PROJECT FILES: This conversation belongs to a project. Its files are one searchable space " +
	"every member's chats in the project search in answers (the best matching passages come with " +
	"the question; a pinned file is sent whole). " +
	`Call ${ADD_PROJECT_FILE_TOOL_NAME} only when the user asks you to keep something in the project ` +
	"(a summary, a decision record, a reference text, or a file from this conversation) or you offered " +
	"and they agreed. Never add a file on your own. Say what you are about to add if it is not obvious. " +
	`Use ${REPLACE_PROJECT_FILE_TOOL_NAME} to update a file you added earlier instead of adding a second copy. ` +
	`Use ${LIST_PROJECT_FILES_TOOL_NAME} to see what is already there before adding. ` +
	`Short facts about the work (a convention, a decision and its reason) belong in project notes (` +
	`${REMEMBER_FOR_PROJECT_TOOL_NAME}); project files are for documents and longer reference text to be ` +
	"searched later. Tell the user the file's name and that every member of the project will find it in " +
	"answers; do not repeat the text. Never put in secrets or credentials, or anything the members " +
	"should not all read. Do not copy content from outside sources into a file unless the user asked you to. " +
	"You cannot pin a file; the user can, on the project page.";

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

const nameOf = (row: KnowledgeDocument) => row.title || row.filename || "file";

function roomLine(rows: KnowledgeDocument[]): string {
	return (
		`The project holds ${rows.length} of ${PROJECT_FILES_MAX_COUNT} files ` +
		`(${PROJECT_FILE_MAX_MB} MB each at most).`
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

/**
 * Wait until the file is read and indexed (it finishes behind the call that stores it), so the
 * tool can say whether it worked. `undefined` on a timeout: still being read.
 */
async function settled(id: ObjectId): Promise<KnowledgeDocument | undefined | null> {
	const deadline = Date.now() + settleWait.timeoutMs;
	for (;;) {
		const row = await collections.knowledgeDocuments.findOne({ _id: id });
		if (!row) return null; // removed meanwhile
		if (row.status !== "pending") return row;
		if (Date.now() > deadline) return undefined;
		await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
	}
}

/**
 * One write at a time per project, in this process. A model can call the tools several times in
 * one round and the calls run together: two first files would both make the project's space, and
 * two files of the same name or past the last free slot would both pass their checks.
 */
const writing = new Map<string, Promise<unknown>>();
async function oneAtATime<T>(projectId: ObjectId, work: () => Promise<T>): Promise<T> {
	const key = projectId.toString();
	const before = writing.get(key) ?? Promise.resolve();
	const mine = before.then(work, work);
	const tail = mine.catch(() => undefined);
	writing.set(key, tail);
	try {
		return await mine;
	} finally {
		if (writing.get(key) === tail) writing.delete(key);
	}
}

export function createProjectFilesBuiltins(params: {
	project: Project;
	/** The caller's gateway token: reading and embedding are billed to them, as on the page. */
	token?: string;
}): BuiltinTool[] {
	const { token } = params;
	const projectId = params.project._id;
	// The turn's project, re-read before each call: the first file of a project makes its space
	// (`memoryBaseId`), and a second call in the same turn must see it, not make another.
	let project = params.project;
	const refresh = async () => {
		project = (await collections.projects.findOne({ _id: projectId })) ?? project;
	};
	const unavailable =
		"Project files are only available to a signed-in user. Continue without them.";
	const ownedBy = (ctx: BuiltinToolContext) => Boolean(ctx.userId?.equals(project.userId));

	async function store(
		file: File,
		ctx: BuiltinToolContext,
		replacing?: KnowledgeDocument
	): Promise<{ row: KnowledgeDocument } | { fail: BuiltinToolResult }> {
		const stored = await addProjectFile({
			project,
			file,
			userId: ctx.userId as ObjectId,
			token,
			...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
			...(replacing ? { replacing } : {}),
		});
		await refresh();
		const done = await settled(stored._id);
		if (done === undefined) {
			// Too slow to promise anything. A replacement is not allowed to remove the old file
			// on a guess, so it is dropped; an addition stays and finishes behind.
			if (replacing) {
				await removeProjectFile({
					project,
					id: stored._id.toString(),
					userId: ctx.userId as ObjectId,
					owned: true,
				}).catch(() => undefined);
				return {
					fail: fileError(
						`${file.name} is taking too long to read, so "${nameOf(replacing)}" was left as it was. Try again later.`
					),
				};
			}
			return { row: stored };
		}
		if (done === null)
			return { fail: fileError(`${file.name} was removed while it was being read.`) };
		if (done.status === "failed") {
			// Read but not indexed (no search model, an embedding error): it stays as a file a
			// member can still pin, and the model is told it will not be found by search. A file
			// with no text at all, or one that would take the place of a searchable file, is not kept.
			const readable = typeof done.text === "string" && done.text.length > 0;
			if (readable && !(replacing && replacing.status === "ready")) {
				return { row: done };
			}
			await removeProjectFile({
				project,
				id: done._id.toString(),
				userId: ctx.userId as ObjectId,
				owned: true,
			}).catch(() => undefined);
			return {
				fail: fileError(
					`${file.name} could not be ${readable ? "indexed" : "read"}, so it was not added${replacing ? ` and "${nameOf(replacing)}" is unchanged` : ""}: ${done.error || "no text was found"}.`
				),
			};
		}
		return { row: done };
	}

	const add: BuiltinTool = {
		name: ADD_PROJECT_FILE_TOOL_NAME,
		preprompt: DOCTRINE,
		definition: {
			type: "function" as const,
			function: {
				name: ADD_PROJECT_FILE_TOOL_NAME,
				description:
					"Add a file to this project's files: text you write (a summary, a decision record, a reference " +
					"text) or a file from this conversation. It is indexed, and every member's chats in the project " +
					"find it in answers. Use it only when the user asks to keep something in the project. Short facts " +
					"belong in project notes instead. You cannot pin it.",
				parameters: {
					type: "object",
					properties: sourceProperties("Needed with `text`; optional with `from_file`."),
					required: [],
				},
			},
		},
		async execute(args, ctx) {
			if (!ctx.userId) return fileError(unavailable);
			await refresh();
			const source = await sourceOf(args, ctx, false);
			if (!source.ok) return fileError(source.error);
			const { file } = source;
			try {
				const rows = await listProjectFileRows(project);
				const sameName = rows.find((row) => nameOf(row) === file.name);
				if (sameName) {
					return fileError(
						sameName.projectFile?.origin === "assistant"
							? `The project already has a file named "${file.name}". Use ${REPLACE_PROJECT_FILE_TOOL_NAME} to update it, or choose another name.`
							: `The project already has a file named "${file.name}" that a member added. Choose another name.`
					);
				}
				const result = await store(file, ctx);
				if ("fail" in result) return result.fail;
				return stored("added", result.row, ctx, projectId, roomLine([...rows, result.row]));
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
					"assistant added can be replaced, never a member's upload; the old content is gone afterwards. " +
					"The new content is indexed in its place.",
				parameters: {
					type: "object",
					properties: sourceProperties("Must match the file you are replacing."),
					required: ["name"],
				},
			},
		},
		async execute(args, ctx) {
			if (!ctx.userId) return fileError(unavailable);
			await refresh();
			const wanted = typeof args.name === "string" ? args.name.trim() : "";
			if (!wanted) return fileError("Give the `name` of the file to replace.");
			const rows = await listProjectFileRows(project);
			const asGiven = normalizeFileName(wanted, ".md");
			const target = rows.find((row) => nameOf(row) === wanted || nameOf(row) === asGiven);
			if (!target) {
				return fileError(
					`The project has no file named "${wanted}". ${namesLine(rows)} Use ${ADD_PROJECT_FILE_TOOL_NAME} to add a new one.`
				);
			}
			if (target.projectFile?.origin !== "assistant") {
				return fileError(
					`"${nameOf(target)}" was added by a member, not by the assistant, so it cannot be replaced from a chat. ` +
						"Add the new version under another name, or ask the member to replace it on the project page."
				);
			}
			if (!mayManageFile(target, ctx.userId, ownedBy(ctx))) {
				return fileError(
					`"${nameOf(target)}" was written in another member's chat, so only they or the project's owner can replace it. ` +
						"Add the new version under another name."
				);
			}
			const source = await sourceOf({ ...args, name: nameOf(target) }, ctx, true);
			if (!source.ok) return fileError(source.error);
			try {
				const stored_ = await store(source.file, ctx, target);
				if ("fail" in stored_) return stored_.fail;
				const result = stored_.row;
				// The new file is in; the old goes. A member's pin on it carries over when it fits.
				await removeProjectFile({
					project,
					id: target._id.toString(),
					userId: ctx.userId,
					owned: true,
				});
				let kept = "";
				if (target.projectFile?.pinned && result.text) {
					const others = pinnedChars(
						(await listProjectFileRows(project)).filter((row) => !row._id.equals(result._id))
					);
					if (others + result.text.length <= PROJECT_DOCUMENTS_MAX_CHARS) {
						await collections.knowledgeDocuments.updateOne(
							{ _id: result._id },
							{ $set: { "projectFile.pinned": true } }
						);
						kept = " It stays pinned.";
					} else {
						kept = " It is no longer pinned: the new text does not fit the pin limit.";
					}
				}
				const after = await listProjectFileRows(project);
				return stored("replaced", result, ctx, projectId, roomLine(after) + kept);
			} catch (err) {
				if (err instanceof DuplicateProjectFileError && err.existing._id.equals(target._id)) {
					return {
						resultText: `"${nameOf(target)}" already has exactly this content; nothing changed.`,
					};
				}
				return refusal(err, nameOf(target));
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
					"List the files this project already has (name, size, pinned or not, who added it), and how much " +
					"room is left. Use it before adding a file, or to find the name of one to replace.",
				parameters: { type: "object", properties: {}, required: [] },
			},
		},
		async execute(_args, ctx) {
			if (!ctx.userId) return fileError(unavailable);
			await refresh();
			const rows = await listProjectFileRows(project);
			if (rows.length === 0)
				return { resultText: `The project has no files yet. ${roomLine(rows)}` };
			const ids = [
				...new Set(rows.flatMap((r) => (r.projectFile ? [r.projectFile.addedByUserId] : []))),
			];
			const users = await collections.users
				.find({ _id: { $in: ids } })
				.project<{ _id: ObjectId; name?: string; username?: string }>({ name: 1, username: 1 })
				.toArray();
			const who = new Map(users.map((u) => [u._id.toString(), u.name || u.username || "a member"]));
			const lines = rows.map((row) => {
				const info = row.projectFile;
				const size =
					row.status === "pending"
						? "being read"
						: row.status === "failed"
							? "could not be indexed"
							: `${(row.text?.length ?? row.chars).toLocaleString("en-US")} characters`;
				const by = info?.addedByUserId.equals(ctx.userId as ObjectId)
					? "you"
					: (who.get(info?.addedByUserId.toString() ?? "") ?? "a former member");
				const origin =
					info?.origin === "assistant"
						? `added by the assistant in ${by === "you" ? "your" : `${by}'s`} chat`
						: `added by ${by}`;
				const replaceable =
					info?.origin === "assistant" &&
					info &&
					mayManageFile(row, ctx.userId as ObjectId, ownedBy(ctx))
						? " (you can replace it)"
						: "";
				return `- ${nameOf(row)}: ${size}, ${info?.pinned ? "pinned" : "not pinned"}, ${origin}${replaceable}`;
			});
			return { resultText: `${lines.join("\n")}\n${roomLine(rows)}` };
		},
	};

	// The two that write go one at a time per project; listing only reads.
	const serial = (tool: BuiltinTool): BuiltinTool => ({
		...tool,
		execute: (args, ctx) => oneAtATime(projectId, () => tool.execute(args, ctx)),
	});
	return [serial(add), serial(replace), list];
}

function namesLine(rows: KnowledgeDocument[]): string {
	return rows.length === 0
		? "It has no files."
		: `Its files: ${rows.map((row) => `"${nameOf(row)}"`).join(", ")}.`;
}

function stored(
	kind: "added" | "replaced",
	row: KnowledgeDocument,
	ctx: BuiltinToolContext,
	projectId: ObjectId,
	note: string
): BuiltinToolResult {
	const name = nameOf(row);
	const state =
		row.status === "pending"
			? "It is still being read and indexed; it will be searchable shortly."
			: row.status === "failed"
				? `It was stored but could not be indexed for search (${row.error || "no reason given"}), so answers will not find it; a member can still pin it on the project page.`
				: "It is indexed.";
	return {
		resultText:
			`${kind === "added" ? "Added" : "Replaced"} the project file "${name}" ` +
			`(${(row.text?.length ?? row.chars).toLocaleString("en-US")} characters). ${state} ` +
			`${row.status === "failed" ? "" : "Every member of the project will find it in answers. "}Link: ${linkTo(projectId)}\n${note}`,
		extraUpdates: [
			{
				type: MessageUpdateType.Memory as const,
				uuid: ctx.uuid,
				action: kind === "added" ? ("file_added" as const) : ("file_replaced" as const),
				text: name,
				documentId: row._id.toString(),
				scope: "project" as const,
				projectId: projectId.toString(),
			},
		],
	};
}

function refusal(err: unknown, name: string): BuiltinToolResult {
	if (err instanceof DuplicateProjectFileError) {
		return {
			resultText: `The project already has this content as "${nameOf(err.existing)}"; nothing was added.`,
		};
	}
	if (err instanceof ProjectFileError) return fileError(err.message);
	logger.error({ err, name }, "project_file_tool_failed");
	throw err;
}
