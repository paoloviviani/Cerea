import type { ReasoningEffort as Effort } from "#lib/utils/reasoningEfforts.ts";
import type { ObjectId } from "mongodb";
import type { Message } from "./Message";
import type { PlanState } from "./Plan";
import type { Timestamps } from "./Timestamps";
import type { OwnerKey } from "./OwnerKey";
import type { Project } from "./Project";

export interface Conversation extends Timestamps {
	_id: ObjectId;

	sessionId?: string;
	/** Owner: the `ObjectId` of a user, or their person key (ADR 0161). Compare with `isKeyOfUser`. */
	userId?: OwnerKey;

	/**
	 * Set on a sub-chat only (ADR 0174): the chat that started it. A chat with a parent is in no
	 * list, search or count of chats, and is moved and deleted with it. It is archived on its own:
	 * its `archivedAt` never says that the parent is (`server/subChats/`, `docs/dev/sub-chats.md`).
	 * Absent, never null, on an ordinary chat.
	 */
	parentConversationId?: ObjectId;

	model: string;

	/**
	 * The connectors whose tools the assistant has loaded in this conversation
	 * (`load_tools`, ADR 0104), as connector keys, in the order they were
	 * loaded. They stay loaded on later turns, and a later load is appended, so
	 * the start of the request stays the same and prompt caching keeps working.
	 * (`mcpSelection`, the per-chat selection this replaced, is no longer read.)
	 */
	loadedConnectors?: string[];

	/**
	 * The computer this conversation's "Open browser" used (`browser/machineChoice.ts`): from then on the
	 * composer's Open browser offers it first.
	 */
	browserDeviceId?: string;

	/**
	 * When the user last really talked in this chat: they sent a message, an
	 * assistant turn finished (or failed in front of them), or a scheduled run
	 * posted. The sidebar groups and sorts by it. Housekeeping never moves it
	 * (sweepers, title or model changes, backfills), unlike `updatedAt`. Absent
	 * only before the backfill migration has run; readers fall back to `updatedAt`.
	 */
	lastActivityAt?: Date;

	/**
	 * When the owner archived the chat (hidden from the sidebar, the chats list
	 * and project lists, shown under /chats?tab=archived). Null or absent when
	 * not archived. Cleared by Unarchive and by sending a message in the chat.
	 * Archiving a project chat also clears `projectId`.
	 */
	archivedAt?: Date | null;

	title: string;
	/**
	 * Where `title` came from. `fallback`: the model could not name the chat
	 * and the title is a trimmed first sentence, so a later turn may try again
	 * (`titleAttempts` bounds that); `model`: the model named it; `user`: the
	 * user renamed it, and nothing may overwrite it. Absent on conversations
	 * that predate this field, and on a chat not yet titled.
	 */
	titleSource?: "fallback" | "model" | "user";
	/** How many times a model was asked to title this chat. */
	titleAttempts?: number;
	rootMessageId?: Message["id"];
	messages: Message[];

	preprompt?: string;

	/**
	 * The project this conversation belongs to, if any. Set at creation, and
	 * changed by an explicit move (`moveConversationToProject`). A project
	 * supplies the standing context every turn is generated against, read from
	 * this field at each turn; a move therefore applies from the next message
	 * on and rewrites nothing in the history.
	 */
	projectId?: Project["_id"];

	/**
	 * Message ids already written into the project's memory base, so a
	 * conversation revisited or branched does not index the same exchange
	 * twice. Only written when the project has `indexPastChats` on.
	 */
	indexedMessageIds?: string[];

	/**
	 * Knowledge bases attached to this conversation by hand, from the
	 * composer's upload menu. Used in addition to any bases the conversation's
	 * project carries, never instead of them, and validated at attach time
	 * against the attacher's own access — every later turn re-checks the
	 * reader's reach at retrieval, so a share revoked after attaching simply
	 * stops contributing passages.
	 */
	knowledgeBaseIds?: string[];

	userAgent?: string;

	/**
	 * Set when a scheduled run answered in this conversation (`schedules/
	 * chatScheduleExecutor.ts`) and cleared when its owner opens it: the
	 * sidebar's unread dot.
	 */
	scheduledUnread?: true;

	/** The user's web-search consent for this conversation (ADR 0058's plan). */
	webSearch?: boolean;

	/**
	 * Tools the user has approved for the rest of this conversation, under
	 * the global `manual` tool-approval policy (ADR 0075): tool names,
	 * server-qualified for MCP calls. Written only from a resolved approval
	 * prompt ("accept for the conversation"), never by the model. Dies with
	 * the conversation; there is no cross-chat grant.
	 */
	approvedTools?: string[];

	/**
	 * Web addresses `web_fetch` may read again in this conversation without asking (ADR 0075): results
	 * of its searches and pages it was allowed to read. Written only by those tools
	 * (`readableAddresses.ts`), capped, and gone with the conversation.
	 */
	readableAddresses?: string[];

	/**
	 * The files of shared folders (`cerea-files`) this conversation read or wrote, newest last, each
	 * at the last revision seen: what a save is checked against (`mcp/sharedFolderFiles.ts`). Written
	 * only there, capped, never sent to a client, and gone with the conversation.
	 */
	folderFiles?: Array<{ deviceId: string; path: string; revision: string }>;

	/**
	 * The replacements this conversation can undo, newest last: which computer keeps the earlier file
	 * under which id (`mcp/undoFileChange.ts`). Written with targeted updates only, capped, never sent
	 * to clients but for the ids already undone, and never exported.
	 */
	folderUndos?: Array<{ id: string; deviceId: string; undone: boolean }>;

	/**
	 * Tools an MCP App page may call for the rest of this conversation (`"<server>:<tool>"`): the user's
	 * own grants from the page's approval card. A separate list on purpose (ADR 0132): a
	 * grant given to the model's call never covers a page's call, and the other way round.
	 */
	approvedAppTools?: string[];

	/**
	 * The page-call approval waiting for the user's click (at most one): its id is issued with the 409 and
	 * is bound to the call (connector, tool, arguments, user); consumed once. Short-lived.
	 */
	appApprovals?: Array<{ id: string; hash: string; exp: Date }>;

	/**
	 * Chat-local override of `Settings.toolApprovalPolicy` (ADR 0075). Absent
	 * means this chat follows the user's setting. Set by the composer's
	 * toggle, in either direction — turning always-allow on for one chat
	 * under a `manual` default, or back to manual for one chat under an
	 * always-allow default. Settings hold the default; this is per-chat state.
	 */
	toolApprovalOverride?: "always-allow" | "manual";
	/** Thinking effort chosen for this conversation; unset means the user's
	 * per-model default (`settings.reasoningEffortOverrides`), then the model's. */
	reasoningEffort?: Effort;

	/**
	 * Written by the `update_plan` builtin tool with its own targeted `$set`, so
	 * the messages-only writes in the conversation route never clobber it.
	 */
	plan?: PlanState;

	/**
	 * Artifact versions the owner deleted ("Delete older versions", or the deployment's
	 * "keep at most N versions" sweep), as keys (`artifactVersionKey`, `fileVersionKey`).
	 * Versions are derived from the messages, so a deleted one is marked here and the
	 * message tree stays as it was; a file version's stored bytes are freed as well.
	 * Written only with a targeted `$addToSet`, never by the messages-only writes.
	 */
	prunedArtifactVersions?: string[];

	/**
	 * Sub-agents the owner archived or deleted from In this chat, by the uuid of their call. The
	 * list comes from the messages, which stay as they were, so the choice is marked here; a
	 * deleted one's stored transcript is gone. Written only by `subAgentTranscripts/marks.ts`.
	 */
	archivedSubAgents?: string[];
	deletedSubAgents?: string[];
}
