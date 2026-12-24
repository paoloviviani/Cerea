/**
 * The Office editor for one file of a chat: its signed configuration and where an open session
 * stands. Shared by `/conversation/[id]/euro-office` and `/api/v3`; the caller has checked that
 * the editor is set up. Failures are SvelteKit `error()`s.
 */
import { error } from "@sveltejs/kit";
import type { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { statFile } from "#lib/server/files/downloadFile.ts";
import { isTurnAlive } from "#lib/server/generation/turnLog.ts";
import { addSession, ensureLive, getLive } from "#lib/server/documents/live/liveDocument.ts";
import { lockActive } from "#lib/server/documents/live/turnLock.ts";
import { buildEditorSession } from "./session";
import {
	EDITOR_TOOL,
	attachmentShaOf,
	isOwnSave,
	latestVersionOf,
	recordedUpdateFor,
} from "./store";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import { documentKey } from "./tokens";

export interface OpenRequest {
	name: string;
	sha256: string;
	/** The message that holds the file. */
	messageId: string;
	mode: "edit" | "view";
	mobile: boolean;
	lang: "en" | "it";
	dark: boolean;
}

/**
 * The signed editor configuration for one version of one of this conversation's files.
 *
 * The owner of the conversation only (`ownerCondition`): anyone else (a shared link, another user)
 * gets the preview. A version is opened for editing only when it is the file's newest; any other
 * asked-for edit is answered as `view`, so an old version can never be saved over the current one
 * by accident. Two windows of the owner on the same version share one editing session (the same
 * document key): the editor's own co-editing, one version when they close.
 */
export async function openEditor(
	locals: App.Locals,
	conversationId: ObjectId,
	request: OpenRequest
) {
	const { name, sha256, messageId, mobile, lang, dark } = request;
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1, messages: { $elemMatch: { id: messageId } } } }
	);
	if (!conversation) error(404, "Conversation not found");
	if (!conversation.messages?.[0]) error(404, "Message not found");

	// The version must be this conversation's own (a withheld or foreign file refuses here too).
	const produced = await collections.codeExecutionOutputs.findOne(
		{ conversationId, name, sha256, tool: { $ne: "mcp_app" } },
		{ projection: { withheld: 1, supersededSha256: 1, turnMessageId: 1 } }
	);
	if (produced?.withheld) error(403, "This file is not available.");
	if (!produced) await statFile(sha256, conversationId);

	const latest = await latestVersionOf(conversationId, name);
	const newest = latest ? latest.sha256 : await attachmentShaOf(conversationId, name);
	// The live document (ADR 0135): the newest version is shown and edited through its working copy,
	// which may hold the user's changes that are in no version yet. Older versions open as they are.
	const live = await getLive(conversationId, name);
	const onLive = newest === sha256 || live?.workingSha === sha256;
	// The assistant has the file this turn (ADR 0135, turn-based editing): it opens for reading, and the
	// page reopens it for editing when the turn ends.
	const locked = lockActive(live);
	// Say so to the turn waiting for the editors to go to reading (turnLock.ts).
	if (locked) {
		await collections.liveDocuments.updateOne(
			{ conversationId, name, "turnLock.reopenedAt": { $exists: false } },
			{ $set: { "turnLock.reopenedAt": new Date() } }
		);
	}
	// A version the assistant is still writing in its running turn is read, not edited, even before
	// its first call has taken the file: the turn replaces its bytes in place (the lock above is the
	// stricter rule once the turn has touched the file; this covers the time before).
	const turnBusy = Boolean(
		produced?.turnMessageId &&
		request.mode === "edit" &&
		onLive &&
		(await isTurnAlive(conversationId, produced.turnMessageId)).alive
	);
	const mode: OpenRequest["mode"] =
		request.mode === "edit" && onLive && !locked && !turnBusy ? "edit" : "view";
	const openSha = onLive && live ? live.workingSha : sha256;
	if (onLive && !live && newest) {
		await ensureLive({
			conversationId,
			userId: locals.user?._id,
			name,
			sha: sha256,
			messageId,
		});
	}

	const user = locals.user;
	const session = await buildEditorSession({
		scope: {
			cid: conversationId.toString(),
			name,
			sha: openSha,
			mid: messageId,
			...(user ? { uid: user._id.toString() } : {}),
			...(locals.appSignIn ? { asid: locals.appSignIn.id } : {}),
		},
		mode,
		mobile,
		lang,
		dark,
		user: {
			id: user ? user._id.toString() : (locals.sessionId ?? "anonymous"),
			name: (user?.name || user?.username || "User").slice(0, 120),
		},
	});
	if (!session) error(404, "Not available");
	if (onLive && mode === "edit") {
		// Remember which session is open, and on which snapshot it started: the forced saves of the
		// assistant's reads and of "Save a version" are asked of exactly these.
		const liveNow = await getLive(conversationId, name);
		await addSession(conversationId, name, {
			key: documentKey({
				cid: conversationId.toString(),
				name,
				sha: openSha,
				asid: locals.appSignIn?.id,
			}),
			baseSha: liveNow?.baseSha ?? newest ?? sha256,
		});
	}
	// A version made while the assistant was editing the same file (it leaves the assistant's behind).
	return {
		apiUrl: session.apiUrl,
		config: session.config,
		mode,
		sessionSha: openSha,
		assistantWorking: locked,
		keptBoth: Boolean(produced?.supersededSha256),
		...(turnBusy ? { turnBusy: true } : {}),
	};
}

/**
 * Where a file stands relative to the editing session the page opened on `sha`.
 *
 * `own`: the newest version is the one the session opened or one of its own saves, so the open
 * editor is current; when it is a save the panel does not know yet, `update` lists it so the panel
 * can show it. Not `own`: something else wrote a newer version (the assistant, a restore) and the
 * editor is showing an older one. `shownOwn`: the same question for the version the panel shows
 * (`shown`). The caller has checked the conversation's owner.
 */
export async function editorStatus(
	conversationId: ObjectId,
	name: string,
	sha: string,
	shown: string,
	/** The app's sign-in, when an app's session is asked about. */
	asid?: string
) {
	const sessionKey = documentKey({ cid: conversationId.toString(), name, sha, asid });
	const latest = await latestVersionOf(conversationId, name);
	// The editor is current while the working copy is what it opened on or what it wrote last; a
	// newer snapshot that does not come from it (the assistant, a restore) makes it stale.
	const live = await getLive(conversationId, name);
	const own = live
		? live.workingSha === sha || live.workingSession === sessionKey
		: isOwnSave(latest, sha, sessionKey);
	// The versions the panel may not list yet: this session's own saves and the saves of an earlier
	// editing session that came after the assistant's edit (the user's words, kept and shown). All
	// of them, in order, not only the newest: the panel numbers the versions it knows, so a gap would
	// make "v3" read "v2".
	const baseRow = await collections.codeExecutionOutputs.findOne(
		{ conversationId, name, sha256: sha },
		{ projection: { version: 1 } }
	);
	const unlisted = (
		await collections.codeExecutionOutputs
			.find(
				{
					conversationId,
					name,
					sha256: { $ne: sha },
					...(typeof baseRow?.version === "number" ? { version: { $gt: baseRow.version } } : {}),
					// An app's saves too: the panel lists them and shows the newest.
					$or: [{ tool: { $in: [EDITOR_TOOL, APP_EDIT_TOOL] } }, { editorSession: sessionKey }],
				},
				{ projection: { sha256: 1 } }
			)
			.sort({ version: -1, createdAt: -1 })
			.limit(20)
			.toArray()
	).reverse();
	const updates = (
		await Promise.all(unlisted.map((row) => recordedUpdateFor(conversationId, row.sha256)))
	).filter((u): u is NonNullable<typeof u> => u !== null);
	const update = updates.at(-1) ?? null;
	const shownRow =
		shown === sha
			? null
			: await collections.codeExecutionOutputs.findOne(
					{ conversationId, name, sha256: shown },
					{ projection: { tool: 1, editorSession: 1 } }
				);
	const shownOwn =
		shown === sha || (shownRow?.tool === EDITOR_TOOL && shownRow.editorSession === sessionKey);
	return {
		shownOwn,
		own,
		latest: latest ? { sha256: latest.sha256, size: latest.size } : null,
		update,
		updates,
		/** Versions that hold typing the editor sent late (kept beside the assistant's result); the pane says so once. */
		sideKept: (
			await collections.codeExecutionOutputs
				.find({ conversationId, name, sideVersion: true }, { projection: { sha256: 1 } })
				.sort({ createdAt: -1 })
				.limit(5)
				.toArray()
		).map((row) => row.sha256),
		/** The assistant has the file this turn: editors are in reading until it is done (a lease, so never for good). */
		assistantWorking: lockActive(live),
	};
}
