/**
 * Everything a conversation stored outside its own document, removed together.
 *
 * There are four routes that delete conversations — two singular, two bulk,
 * across the v1 and v2 APIs — and each used to call the deliverables cleanup
 * directly. That worked for as long as deliverables were the only thing a
 * conversation left behind, and stopped being true when attachments arrived:
 * the files were never deleted anywhere, and adding the call to four places
 * would have set the same trap for the fifth route somebody writes next.
 *
 * So the routes call this, and this knows the list. Adding another kind of
 * stored thing means adding it here, once.
 */

import { deleteConversationDeliverables } from "#lib/server/execution/deliverables.ts";
import { deleteConversationAttachments } from "#lib/server/files/deleteConversationAttachments.ts";
import { deleteDerived } from "#lib/server/knowledge/deleteDerived.ts";
import { legacyShares } from "#lib/server/legacyShares.ts";
import { logger } from "#lib/server/logger.ts";
import { deleteTurnRecords } from "#lib/server/generation/turnRecords.ts";
import { deleteConversationWebFetchCache } from "#lib/server/webFetchCache.ts";
import { deleteConversationBrowserScopes } from "#lib/server/browser/kept.ts";
import { deleteConversationSharedArtifacts } from "#lib/server/sharing/shares.ts";
import { deleteConversationTasks } from "#lib/server/backgroundTasks/store.ts";
import { collections } from "#lib/server/database.ts";
import type { Conversation } from "#lib/types/Conversation.ts";

/**
 * The legacy share links made from these conversations, and the files copied
 * for them. Sharing is gone (nothing creates or serves a link), but rows made
 * by an older version may remain, and "delete this conversation" must not
 * leave a copy of it behind. The rows go first, so the data is gone whatever
 * happens to the files; the sweep retries those. Found by `conversationId`,
 * which every link made after it was kept carries.
 */
export async function deleteConversationShares(
	conversationId: Conversation["_id"] | Conversation["_id"][]
): Promise<void> {
	const ids = Array.isArray(conversationId) ? conversationId : [conversationId];
	if (ids.length === 0) return;
	const shareRows = await legacyShares();
	const shares = await shareRows
		.find({ conversationId: { $in: ids } })
		.project<{ _id: unknown }>({ _id: 1 })
		.toArray();
	if (shares.length === 0) return;
	const shareIds = shares.map((share) => String(share._id));
	await shareRows.deleteMany({ _id: { $in: shareIds } } as never);
	await deleteConversationAttachments(shareIds);
}

/**
 * Delete the deliverables, the attachments, any legacy share links, the fetched-page
 * text cache and the indexed transcript of a conversation, or of a set of them.
 *
 * The transcript is the project's memory of it: `indexConversation` writes
 * `chat:conversation:<id>` into the project's memory base, and every later
 * turn searches it. Left behind, a deleted conversation stays retrievable.
 * It is found by handle in *any* base, because the base that holds it is
 * whichever the project pointed at when it was written. All four delete
 * routes come through here (the v1 bulk route, unlike v2's, does not exclude
 * project conversations), so this is the one place that has to know.
 *
 * A constraint for whoever moves a conversation *out of* a project: it must
 * call `deleteDerived({ conversationId })` too, or the transcript stays in
 * the project's memory. `moveConversationToProject` is that one place.
 *
 * Both halves are attempted even if one throws — `allSettled`, not `all`.
 * These are independent stores, and a failure to remove a code-execution
 * output is not a reason to leave somebody's uploaded PDF in the database.
 * Each half already logs its own failures per file.
 */
/** Give a deleted conversation's server sandbox back (best effort; the idle timeout is the backstop). */
async function releaseSandboxes(conversationId: Conversation["_id"] | Conversation["_id"][]) {
	try {
		const { releaseConversationSandboxes } =
			await import("#lib/server/codeExecution/serverBackend.ts");
		await releaseConversationSandboxes(conversationId);
	} catch (err) {
		logger.debug({ err }, "conversation_sandbox_release_failed: the idle timeout releases it");
	}
}

/**
 * A helper paused for the user's approval (C317) keeps its working thread in `subAgentRuns`:
 * conversation content, so it goes with the conversation like its background tasks do.
 */
async function deleteConversationSubAgentRuns(
	conversationId: Conversation["_id"] | Conversation["_id"][]
): Promise<void> {
	const ids = Array.isArray(conversationId) ? conversationId : [conversationId];
	if (ids.length === 0) return;
	await collections.subAgentRuns.deleteMany({ conversationId: { $in: ids } });
}

/** Work handed off by a chat or to it (ADR 0174): the task's text goes with either. */
async function deleteConversationSubChatRuns(
	conversationId: Conversation["_id"] | Conversation["_id"][]
): Promise<void> {
	const ids = Array.isArray(conversationId) ? conversationId : [conversationId];
	if (ids.length === 0) return;
	await collections.subChatRuns.deleteMany({
		$or: [{ parentConversationId: { $in: ids } }, { subChatId: { $in: ids } }],
	});
}

/** What each sub-agent did (its transcript): conversation content, deleted with it. */
async function deleteConversationSubAgentTranscripts(
	conversationId: Conversation["_id"] | Conversation["_id"][]
): Promise<void> {
	const ids = Array.isArray(conversationId) ? conversationId : [conversationId];
	if (ids.length === 0) return;
	await collections.subAgentTranscripts.deleteMany({ conversationId: { $in: ids } });
}

export async function deleteConversationStorage(
	conversationId: Conversation["_id"] | Conversation["_id"][]
): Promise<void> {
	const results = await Promise.allSettled([
		deleteConversationDeliverables(conversationId),
		deleteConversationAttachments(conversationId),
		deleteDerived({ conversationId }),
		deleteConversationShares(conversationId),
		deleteConversationWebFetchCache(conversationId),
		deleteConversationBrowserScopes(conversationId),
		releaseSandboxes(conversationId),
		deleteConversationSharedArtifacts(conversationId),
		deleteTurnRecords(conversationId),
		deleteConversationTasks(conversationId),
		deleteConversationSubAgentRuns(conversationId),
		deleteConversationSubAgentTranscripts(conversationId),
		deleteConversationSubChatRuns(conversationId),
	]);
	// The first two log their own failures. These do not, and they are the
	// privacy ones; the daily orphan sweep retries what they leave.
	const derived = results[2];
	const shares = results[3];
	if (shares.status === "rejected") {
		logger.error(
			{ err: shares.reason },
			"conversation_share_delete_failed: the orphan sweep will retry"
		);
	}
	const fetchCache = results[4];
	if (fetchCache.status === "rejected") {
		logger.error(
			{ err: fetchCache.reason },
			"conversation_web_fetch_cache_delete_failed: the entries expire with their TTL"
		);
	}
	const scopes = results[5];
	if (scopes.status === "rejected") {
		logger.error(
			{ err: scopes.reason },
			"conversation_browser_scopes_delete_failed: they lapse on their own within hours"
		);
	}
	const artifactShares = results[7];
	if (artifactShares.status === "rejected") {
		// A link that outlives its chat still shows a copy of its artifact: the privacy one.
		logger.error(
			{ err: artifactShares.reason },
			"conversation_artifact_share_delete_failed: the links keep resolving until removed"
		);
	}
	const turnRecords = results[8];
	if (turnRecords.status === "rejected") {
		logger.error({ err: turnRecords.reason }, "conversation_turn_records_delete_failed");
	}
	const tasks = results[9];
	if (tasks.status === "rejected") {
		logger.error({ err: tasks.reason }, "conversation_background_tasks_delete_failed");
	}
	const transcripts = results[11];
	if (transcripts.status === "rejected") {
		logger.error({ err: transcripts.reason }, "conversation_sub_agent_transcripts_delete_failed");
	}
	const subChatRuns = results[12];
	if (subChatRuns.status === "rejected") {
		logger.error({ err: subChatRuns.reason }, "conversation_sub_chat_runs_delete_failed");
	}
	if (derived.status === "rejected") {
		logger.error(
			{ err: derived.reason },
			"conversation_memory_delete_failed: the orphan sweep will retry"
		);
	}
}
