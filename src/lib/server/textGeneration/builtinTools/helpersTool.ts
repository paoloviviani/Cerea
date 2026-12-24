import type { ObjectId } from "mongodb";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";
import { singleLine } from "./delegateTool";
import { STATE_WORDS } from "./backgroundTaskTools";
import { helpersDescription, helpersPreprompt } from "./backgroundTaskPrompt";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { deleteTask, listTasks, setTaskArchived } from "#lib/server/backgroundTasks/store.ts";
import {
	eraseSubAgent,
	isSubAgentUnfinished,
	markSubAgentArchived,
} from "#lib/server/subAgentTranscripts/marks.ts";
import type { BackgroundTask } from "#lib/types/BackgroundTask.ts";
import { collectSubAgents, type SubAgentPhase } from "#lib/utils/subAgents.ts";

/**
 * The chat's helpers, as In this chat lists them: its sub-agents (`delegate`, `research`) and its
 * background tasks, to list, archive, restore or delete on the user's request. The same marks and
 * the same store as the panel's routes, so the same rules: a working one is refused.
 */
export const HELPERS_TOOL_NAME = "helpers";

const ACTIONS = ["list", "archive", "restore", "delete"] as const;
type Action = (typeof ACTIONS)[number];

const MAX_LISTED = 40;
const TITLE_SHOWN = 60;

const PHASE_WORDS: Record<SubAgentPhase, string> = {
	working: "working",
	waiting: "waiting for the user",
	done: "done",
	failed: "failed",
	stopped: "stopped",
	background: "moved to the background",
};

interface Helper {
	id: string;
	title: string;
	kind: "helper" | "background task";
	state: string;
	archived: boolean;
	/** It has work to do, so it is neither archived nor deleted. */
	working: boolean;
	/** A task not finished though nothing runs: archived only when named. */
	held?: "needs the user" | "interrupted";
	/** The row of a background task. */
	task?: Pick<BackgroundTask, "_id" | "userId">;
}

/** The turn's own chat, only if it belongs to who the turn is for. */
async function ownChat(ctx: BuiltinToolContext) {
	const { conversationId, userId, sessionId } = ctx;
	if (!conversationId || (!userId && !sessionId)) return null;
	const owner = userId
		? { userId: await ownerFilterValue(userId) }
		: { sessionId, userId: { $exists: false } };
	return collections.conversations.findOne(
		{ _id: conversationId, ...owner },
		{ projection: { "messages.updates": 1, archivedSubAgents: 1, deletedSubAgents: 1 } }
	);
}

/** Every helper of the chat, or null when there is no such chat for this user. */
async function listHelpers(
	ctx: BuiltinToolContext,
	withTasks: boolean
): Promise<{ conversationId: ObjectId; helpers: Helper[] } | null> {
	const conversation = await ownChat(ctx);
	if (!conversation) return null;
	const conversationId = conversation._id;
	const archived = new Set(conversation.archivedSubAgents);
	const deleted = new Set(conversation.deletedSubAgents);
	const tasks =
		withTasks && ctx.userId
			? await listTasks(ctx.userId, conversationId)
			: // Anonymous chats have no background tasks.
				[];
	const movedToTask = new Set(tasks.flatMap((task) => (task.movedFrom ? [task.movedFrom] : [])));

	// What the stored messages record, as the panel reads it, plus the calls of this very turn,
	// which so far only have their transcript row.
	const found = new Map<string, { title: string; phase: SubAgentPhase }>();
	for (const row of collectSubAgents(conversation.messages, false).reverse()) {
		found.set(row.uuid, { title: row.title, phase: row.phase });
	}
	const transcripts = await collections.subAgentTranscripts
		.find({ conversationId }, { projection: { uuid: 1, title: 1, status: 1 } })
		.sort({ createdAt: 1 })
		.toArray();
	for (const row of transcripts) {
		// How the transcript ended, if it has.
		const ended = row.status === "running" || row.status === "waiting" ? undefined : row.status;
		const known = found.get(row.uuid);
		if (!known) {
			found.set(row.uuid, { title: row.title, phase: ended ?? "stopped" });
		} else if (
			ended &&
			ended !== "background" &&
			!["done", "failed", "background"].includes(known.phase)
		) {
			// A stored message is a snapshot: the transcript may have ended since.
			known.phase = ended;
		}
	}

	const helpers: Helper[] = [];
	for (const [uuid, { title, phase }] of found) {
		if (phase === "background" || deleted.has(uuid) || movedToTask.has(uuid)) continue;
		const working = await isSubAgentUnfinished(conversationId, uuid);
		// One paused on an approval is not finished; one whose turn is gone is stopped.
		const shown: SubAgentPhase = working
			? phase === "waiting"
				? "waiting"
				: "working"
			: phase === "waiting"
				? "stopped"
				: phase;
		helpers.push({
			id: uuid,
			title,
			kind: "helper",
			state: PHASE_WORDS[shown],
			archived: archived.has(uuid),
			working,
		});
	}
	for (const task of tasks) {
		helpers.push({
			id: task._id.toString(),
			title: task.title,
			kind: "background task",
			state: STATE_WORDS[task.state],
			archived: !!task.archivedAt,
			working: task.state === "running",
			...(task.state === "needs_user"
				? { held: "needs the user" as const }
				: task.state === "interrupted"
					? { held: "interrupted" as const }
					: {}),
			task,
		});
	}
	return { conversationId, helpers };
}

const name = (helper: Helper) => `${helper.id} "${singleLine(helper.title, TITLE_SHOWN)}"`;

function listing(helpers: Helper[], withTasks: boolean): string {
	if (helpers.length === 0) {
		return `This conversation has no helpers${withTasks ? " and no background tasks" : ""}.`;
	}
	// Archived ones last, newest last: what is left out past the cap is the oldest of them.
	const ordered = [...helpers.filter((h) => h.archived), ...helpers.filter((h) => !h.archived)];
	const shown = ordered.slice(-MAX_LISTED);
	const lines = shown.map(
		(h) => `- ${name(h)}: ${h.kind}, ${h.state}${h.archived ? ", archived" : ""}`
	);
	const left = ordered.length - shown.length;
	if (left > 0) lines.push(`(${left} more not shown, archived ones first.)`);
	return lines.join("\n");
}

type Outcome = "changed" | "as-asked" | "refused";

/** One helper, one change: what really happened to it. */
async function change(
	conversationId: ObjectId,
	helper: Helper,
	action: Exclude<Action, "list">
): Promise<{ outcome: Outcome; text: string }> {
	const refused = (text: string) => ({ outcome: "refused" as const, text });
	if (action !== "restore" && helper.working) {
		return refused(`still working, not ${action === "delete" ? "deleted" : "archived"}`);
	}
	if (action === "archive" && helper.archived) {
		return { outcome: "as-asked", text: "already archived" };
	}
	if (action === "restore" && !helper.archived) {
		return { outcome: "as-asked", text: "not archived, nothing to restore" };
	}
	const { task } = helper;
	try {
		if (!task) {
			if (action === "delete") await eraseSubAgent(conversationId, helper.id);
			else await markSubAgentArchived(conversationId, helper.id, action === "archive");
		} else if (action === "delete") {
			// Refused by the store when a run started since it was listed.
			if (!(await deleteTask(task.userId, task._id))) return refused("not deleted");
		} else if (!(await setTaskArchived(task.userId, task._id, action === "archive"))) {
			return refused(`not ${action}d`);
		}
	} catch (err) {
		logger.warn({ err: String(err) }, "[helpers] could not change a helper");
		return refused("failed");
	}
	return { outcome: "changed", text: `${action}d` };
}

export function createHelpersTool(params: {
	tasks: boolean;
	/** Nobody sent this turn (a scheduled run, a woken chat): nothing is deleted. */
	unattended?: boolean;
}): BuiltinTool {
	return {
		name: HELPERS_TOOL_NAME,
		definition: {
			type: "function",
			function: {
				name: HELPERS_TOOL_NAME,
				description: helpersDescription(params.tasks),
				parameters: {
					type: "object",
					properties: {
						action: { type: "string", enum: [...ACTIONS] },
						ids: { type: "array", items: { type: "string" }, description: "Ids from list." },
					},
					required: ["action"],
				},
			},
		},
		preprompt: helpersPreprompt(params.tasks),
		async execute(args, ctx): Promise<BuiltinToolResult> {
			const action = ACTIONS.find((a) => a === args.action);
			if (!action) return { error: `action must be one of ${ACTIONS.join(", ")}.` };
			if (action === "delete" && params.unattended) {
				return {
					error:
						"helpers delete works only when the user is there to ask, and they did not start this run. Nothing was deleted; archive is possible.",
				};
			}
			const ids = Array.isArray(args.ids)
				? [...new Set(args.ids.filter((id): id is string => typeof id === "string" && !!id))]
				: [];
			if ((action === "restore" || action === "delete") && ids.length === 0) {
				return {
					error: `helpers ${action} needs ids: call helpers with action list first, then pass the ids.`,
				};
			}
			// `ids` that hold no id must not read as "every one".
			const emptyList = Array.isArray(args.ids) && args.ids.length === 0;
			if (action === "archive" && args.ids != null && !emptyList && ids.length === 0) {
				return { error: "ids must be a list of ids from helpers list. Nothing was archived." };
			}
			const found = await listHelpers(ctx, params.tasks);
			if (!found) return { error: "There is no such conversation." };
			const { conversationId, helpers } = found;
			if (action === "list") return { resultText: listing(helpers, params.tasks) };

			const targets = ids.length
				? ids.map((id) => ({ id, helper: helpers.find((h) => h.id === id) }))
				: helpers
						.filter((h) => !h.archived && !h.working && !h.held)
						.map((helper) => ({ id: helper.id, helper }));
			// Without ids, what was passed over is said.
			const passed = ids.length
				? []
				: helpers
						.filter((h) => !h.archived && (h.working || h.held))
						.map((h) => `- ${name(h)}: ${h.working ? "still working" : h.held}, not archived`);
			if (targets.length === 0) {
				const nothing =
					"Nothing to archive: there is no finished helper that is not already archived. Nothing was changed.";
				return { resultText: [nothing, ...passed].join("\n") };
			}

			const lines: string[] = [];
			const counts: Record<Outcome, number> = { changed: 0, "as-asked": 0, refused: 0 };
			for (const { id, helper } of targets) {
				const done = helper
					? await change(conversationId, helper, action)
					: { outcome: "refused" as const, text: "unknown id in this conversation" };
				counts[done.outcome]++;
				lines.push(`- ${helper ? name(helper) : singleLine(id, TITLE_SHOWN)}: ${done.text}`);
			}
			lines.push(...passed);
			const report = lines.join("\n");
			if (counts.changed + counts["as-asked"] === 0) {
				return { error: `Nothing was ${action}d.\n${report}` };
			}
			const after =
				counts.changed === 0
					? ""
					: action === "archive"
						? "\nArchived ones can be restored under Archived in In this chat."
						: action === "delete"
							? "\nThe deleted transcripts are gone for good; the chat's messages stay."
							: "";
			return { resultText: report + after };
		},
	};
}
