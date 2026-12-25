/**
 * `/api/v3/agents`: what a computer answers about its sessions, as the public API's shapes, and the
 * files sent with a message. What is done on the computer is the code panel's shared code
 * (`server/code/panel/`).
 */
import type {
	AgentChangesItem,
	AgentCommandItem,
	AgentItem,
	AgentModelItem,
	AgentModeItem,
	AgentReviewMarkItem,
	AgentUsageTotalsItem,
} from "#lib/api/v3/agentSessions.ts";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { ApiProblem } from "./problem.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { sessionChatPage } from "#lib/server/code/panel/sessionChats.ts";
import { panelRefusal } from "#lib/server/code/panel/refusal.ts";
import { attachmentsOf } from "#lib/server/code/promptAttachments.ts";
import type { ReviewMark } from "#lib/server/code/reviewMarks.ts";
import type { GatewayUsageTotals } from "#lib/server/code/sessionUsage.ts";
import { collections } from "#lib/server/database.ts";
import { deleteAttachmentsOfTakes, storeAttachment } from "#lib/server/files/attachmentStore.ts";
import { logger } from "#lib/server/logger.ts";
import { takeUploads } from "#lib/server/uploads/userUploads.ts";
import type { CodeChanges, CodeDevice, CodeTurnState } from "#lib/types/CodeAgent.ts";
import {
	stepOf,
	type Attachment,
	type Command,
	type Mode,
	type Model,
	type Session,
	type sessionChangeSchema,
} from "#lib/types/machineProtocol.ts";

/*
 * Every wire field is sent, under the name given here, or named as left out, so that a new one fails
 * `npm run check`.
 */
type AssertNever<T extends never> = T;
type SessionChange = z.infer<typeof sessionChangeSchema>;

export type SessionIsMapped = AssertNever<
	Exclude<
		keyof Session,
		| keyof AgentItem
		// `engineId`, `state`, `stopped`, `subagents`, `startedBy`, `permissions`.
		| "backend"
		| "status"
		| "pendingPermissions"
		| "cancelled"
		| "childSummary"
		| "spawnedBy"
		| "permissionMode"
		| "autoClasses"
		// Left out: the sub-agent list's and the timeline's.
		| "parentToolCallId"
		| "usage"
	>
>;
export type StarterIsMapped = AssertNever<
	Exclude<
		keyof NonNullable<Session["spawnedBy"]>,
		// `agentId`; left out: `hop`.
		keyof NonNullable<AgentItem["startedBy"]> | "sessionId" | "hop"
	>
>;
export type CommandIsMapped = AssertNever<
	Exclude<keyof Command, keyof AgentCommandItem | "agent" | "model">
>;
export type ModelIsMapped = AssertNever<
	// Left out: who provides it and what only the engine reads.
	Exclude<keyof Model, keyof AgentModelItem | "providerId" | "contextWindow" | "reasoning">
>;
export type ModeIsMapped = AssertNever<Exclude<keyof Mode, keyof AgentModeItem>>;
export type ChangeIsMapped = AssertNever<
	Exclude<
		keyof SessionChange,
		// `oldText`, `newText`; left out: line counts, which no client shows.
		keyof AgentChangesItem["files"][number] | "before" | "after" | "additions" | "deletions"
	>
>;
export type ChangesAreMapped = AssertNever<
	Exclude<keyof CodeChanges, keyof AgentChangesItem | "legacy">
>;
export type ReviewMarkIsMapped = AssertNever<Exclude<keyof ReviewMark, keyof AgentReviewMarkItem>>;
export type UsageIsMapped = AssertNever<
	Exclude<keyof GatewayUsageTotals, keyof AgentUsageTotalsItem>
>;

const STATES: Record<CodeTurnState, AgentItem["state"]> = {
	idle: "idle",
	running: "running",
	"waiting-permission": "waiting_approval",
	done: "idle",
	error: "error",
};

export function toAgent(session: Session): AgentItem {
	const permissions = stepOf(session.permissionMode, session.autoClasses);
	const spawned = session.spawnedBy;
	return {
		id: session.id,
		workspaceId: session.workspaceId,
		engineId: session.backend,
		title: session.title,
		// The panel's own reading of the computer's status.
		state: STATES[toSession(session).state],
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		modeId: session.modeId ?? null,
		modelId: session.modelId ?? null,
		effort: session.effort ?? null,
		...(permissions ? { permissions } : {}),
		staleDeny: session.staleDeny === true,
		stalePolicy: session.stalePolicy === true,
		stopped: session.cancelled === true,
		...(session.parentId ? { parentId: session.parentId } : {}),
		...(session.rootId ? { rootId: session.rootId } : {}),
		...(session.childSummary
			? {
					subagents: {
						total: session.childSummary.children,
						running: session.childSummary.running,
						waiting: session.childSummary.waiting,
					},
				}
			: {}),
		...(session.background ? { background: session.background } : {}),
		...(spawned
			? {
					startedBy: {
						agentId: spawned.sessionId,
						title: spawned.title,
						...(spawned.computerId ? { computerId: spawned.computerId } : {}),
						...(spawned.computer ? { computer: spawned.computer } : {}),
					},
				}
			: {}),
	};
}

export function toAgentCommand(command: Command): AgentCommandItem {
	return {
		name: command.name,
		...(command.description ? { description: command.description } : {}),
		source: command.source,
		...(command.origin ? { origin: command.origin } : {}),
		hints: command.hints ?? [],
		...(command.agent ? { modeId: command.agent } : {}),
		...(command.model ? { modelId: command.model } : {}),
		subtask: command.subtask === true,
		...(command.shell != null ? { shell: command.shell } : {}),
		shellSnippets: command.shellSnippets ?? [],
		fileRefs: command.fileRefs ?? [],
		...(command.templateHash ? { templateHash: command.templateHash } : {}),
	};
}

export function toAgentModel(model: Model): AgentModelItem {
	return {
		id: model.id,
		label: model.label,
		isDefault: model.isDefault === true,
		images: model.images === true,
		efforts: model.efforts ?? [],
	};
}

export function toAgentMode(mode: Mode): AgentModeItem {
	return {
		id: mode.id,
		label: mode.label,
		...(mode.description ? { description: mode.description } : {}),
	};
}

export function toAgentChanges(changes: CodeChanges): AgentChangesItem {
	return {
		source: changes.source,
		scope: changes.scope,
		running: changes.running,
		...(changes.since ? { since: new Date(changes.since).toISOString() } : {}),
		truncated: changes.truncated === true,
		computerOutdated: changes.legacy === true,
		files: changes.files.map((file) => ({
			path: file.path,
			...(file.status ? { status: file.status } : {}),
			oldText: file.oldText,
			newText: file.newText,
			binary: file.binary === true,
			large: file.large === true,
			redacted: file.redacted === true,
		})),
	};
}

/** Where a message's uploads go, and what reads them back for the computer. */
export interface TakenFiles {
	attachments: () => Promise<Attachment[]>;
	confirm: () => Promise<void>;
	/** `refused`: the message is known not to have arrived, so this send's copies go too. */
	release: (outcome: { refused: boolean }) => Promise<void>;
}

/** Whether a failed send surely left nothing on the computer. */
export function surelyNotSent(err: unknown): boolean {
	const code = panelRefusal(err)?.code;
	return code !== undefined && code !== "computer_did_not_answer" && code !== "upstream_error";
}

/**
 * The files of one message of a session: taken from `/uploads` into the session's attachment store,
 * as the web interface's are stored there. The same duty as `takeUploads`: `confirm` once the
 * computer took the message, `release` otherwise, which leaves the uploads to be sent again.
 */
export function takenFiles(
	locals: App.Locals,
	device: CodeDevice,
	link: MachineLink,
	sessionId: string,
	messageId: string,
	uploads: string[]
): TakenFiles {
	let end: { confirm: () => Promise<void>; release: () => Promise<void> } | undefined;
	// The claim is for this message of this session.
	const claimKey = `code:${sessionId}:${messageId}`;
	const takes = new Set<string>();
	const rowsOf = () => ({ _id: { $in: uploads.map((id) => new ObjectId(id)) } });

	/** Removes the copies this send made or used, unless another one holds or has sent them. */
	async function discard() {
		if (!takes.size) return;
		try {
			const held = await collections.transferTickets.countDocuments({
				...rowsOf(),
				"userUpload.claim.messageId": claimKey,
			});
			if (held) return;
			const key = codeAttachmentKey(device._id.toHexString(), sessionId);
			await deleteAttachmentsOfTakes(key, messageId, [...takes]);
		} catch (err) {
			logger.warn({ err }, "code_upload_discard_failed");
		}
	}

	return {
		async attachments() {
			if (!uploads.length) return [];
			// Nothing is read, billed or stored for a session that is not there.
			await callOp(() => link.sessionGet({ sessionId }));
			const owner = locals.user?._id ?? locals.sessionId;
			const key = codeAttachmentKey(device._id.toHexString(), sessionId);
			try {
				const taken = await takeUploads(
					owner,
					uploads,
					{
						scope: device._id,
						store: async (files, take) => {
							if (files.length) takes.add(take);
							// One at a time: reading a document is a call billed to the user.
							const stored = [];
							for (const file of files) {
								stored.push(await storeAttachment(file, key, messageId, locals.token, take));
							}
							return stored;
						},
					},
					{ messageId: claimKey, locals }
				);
				end = taken;
				// Copies another call made, which this one sends too.
				for (const row of await collections.transferTickets.find(rowsOf()).toArray()) {
					if (row.userUpload?.claim) takes.add(row.userUpload.claim.token);
				}
				// From what this send was answered, never from the store's rows: an earlier attempt
				// under the same id may have read a file that a privacy rule withholds now.
				return await attachmentsOf(key, taken.files);
			} catch (err) {
				await end?.release();
				end = undefined;
				await discard();
				throw err;
			}
		},
		async confirm() {
			// The message is with the computer: a failure here must not say otherwise.
			await end?.confirm().catch((err) => logger.warn({ err }, "code_upload_confirm_failed"));
		},
		async release({ refused }) {
			await end?.release().catch((err) => logger.warn({ err }, "code_upload_release_failed"));
			if (refused) await discard();
		},
	};
}

const conversationPosition = z.object({ computerId: z.string(), agentId: z.string() });

export async function listAgentConversations(
	locals: App.Locals,
	{ cursor, limit }: { cursor?: string; limit: number }
) {
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	const list = "agent-conversations";
	const after = cursor ? decodeCursor(list, conversationPosition, cursor) : undefined;
	const { links, next } = await sessionChatPage(locals, locals.user._id, {
		after: after && { deviceId: after.computerId, sessionId: after.agentId },
		limit,
	});
	return {
		items: links.map((link) => ({
			computerId: link.deviceId,
			agentId: link.sessionId,
			conversationId: link.conversationId,
		})),
		nextCursor: next
			? encodeCursor(list, conversationPosition, {
					computerId: next.deviceId,
					agentId: next.sessionId,
				})
			: null,
	};
}
