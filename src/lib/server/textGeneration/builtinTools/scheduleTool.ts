import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { clampSchedulePermission } from "#lib/server/approval/decide.ts";
import { z } from "zod";
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { isValidTimezone, validateRecurrence } from "#lib/server/schedules/recurrence.ts";
import { executionBackend } from "#lib/server/codeExecution/backend.ts";
import { runStamp } from "#lib/server/schedules/runHeader.ts";
import { offByCapOnly } from "#lib/server/schedules/again.ts";
import {
	createSchedule,
	getSchedule,
	MAX_NAME_LENGTH,
	MAX_OCCURRENCES,
	MAX_PROMPT_LENGTH,
	ScheduleError,
} from "#lib/server/schedules/store.ts";
import { userSignInFresh } from "#lib/server/code/stepUp.ts";
import { tokenNow } from "../utils/freshAuth.ts";
import { userApprovalPolicy } from "#lib/server/schedules/permission.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import type { Recurrence } from "#lib/types/Schedule.ts";
import { recurrenceText } from "#lib/utils/scheduleFormat.ts";
import type { BuiltinTool } from "./types";

/**
 * `schedule`: the assistant makes a scheduled action for the conversation the
 * person is in ("remind me every Friday to…"). The approval gate
 * (`toolInvocation.ts`) judges every call like any acting tool: under Ask a card
 * the person confirms, under Allow it runs at once, on Auto the reviewer decides.
 * A grant for the conversation never covers it, and a turn nobody started always
 * asks. A card's click runs `createScheduleFromChat` through
 * `mcp/resumeElicitation.ts`; a call the gate let run, or one confirmed on a code
 * run's card, runs it from `execute`. Without `ctx.cleared`, `execute` creates
 * nothing.
 */
export const SCHEDULE_TOOL_NAME = "schedule";

/** What the assistant may make on a person's behalf: an approval is not a licence to fill their list. */
export const MAX_ACTIVE_PER_CONVERSATION = 3;
export const MAX_ASSISTANT_SCHEDULES_PER_HOUR = 10;
/** Running schedules made by the runs of one schedule. */
export const MAX_ACTIVE_PER_SCHEDULE_RUNS = 3;

const inputSchema = z.object({
	name: z.string().trim().min(1).max(MAX_NAME_LENGTH),
	prompt: z.string().trim().min(1).max(MAX_PROMPT_LENGTH),
	mode: z.enum(["continue", "new", "dedicated"]).default("continue"),
	permissionMode: z.enum(["ask", "allow"]).default("ask"),
	recurrence: z.unknown(),
	timezone: z.string().trim().optional(),
	maxOccurrences: z.number().int().min(1).max(MAX_OCCURRENCES).nullish(),
});

export interface ScheduleProposal {
	name: string;
	prompt: string;
	mode: "continue" | "new" | "dedicated";
	/** What a run may do about tools that need approval; never looser than the conversation's policy. */
	permissionMode: "ask" | "allow";
	recurrence: Recurrence;
	timezone: string;
	maxOccurrences?: number;
}

export function parseScheduleToolArgs(
	args: Record<string, unknown> | null,
	defaults: { timezone?: string }
): { ok: true; value: ScheduleProposal } | { ok: false; error: string } {
	const parsed = inputSchema.safeParse(args ?? {});
	if (!parsed.success) {
		return {
			ok: false,
			error:
				"A schedule needs a name, the prompt to send, and a recurrence. " +
				`The name is at most ${MAX_NAME_LENGTH} characters and the prompt at most ${MAX_PROMPT_LENGTH}.`,
		};
	}
	const input = parsed.data;
	const timezone = input.timezone || defaults.timezone || "UTC";
	if (!isValidTimezone(timezone)) {
		return { ok: false, error: "That is not a known IANA timezone (for example Europe/Rome)." };
	}
	const recurrence = validateRecurrence(input.recurrence, timezone);
	if (!recurrence.ok) return { ok: false, error: recurrence.error };
	return {
		ok: true,
		value: {
			name: input.name,
			prompt: input.prompt,
			mode: input.mode,
			permissionMode: input.permissionMode,
			recurrence: recurrence.recurrence,
			timezone,
			...(input.maxOccurrences != null ? { maxOccurrences: input.maxOccurrences } : {}),
		},
	};
}

export function createScheduleTool(defaults: {
	timezone?: string;
	/** The turn's own token: the key a chat schedule runs with is made with it. */
	token?: string;
	/** The turn is a scheduled run: the schedule it is a run of. */
	runOf?: string;
}): BuiltinTool {
	return {
		name: SCHEDULE_TOOL_NAME,
		definition: {
			type: "function",
			function: {
				name: SCHEDULE_TOOL_NAME,
				description:
					"Make a scheduled action: the person's prompt sent again on a timetable, " +
					"for example 'every Friday at 16:00 remind me to send the report'. Depending on the " +
					"person's settings it is created at once or only after they confirm it, so call it " +
					"only when they ask for something recurring or later, never to suggest one. The run " +
					"is unattended: " +
					"it can use web search, fetching and documents, but " +
					(executionBackend().supportsUnattended ? "" : "no Python sandbox, and ") +
					"any tool that needs approval is refused. Write `prompt` as the instruction to carry out at " +
					"each run, self-contained. It posts into this conversation by default (`mode: " +
					"continue`); `mode: new` starts a new conversation each run; `mode: dedicated` makes one conversation " +
					"for the schedule, named after it, and every run posts into that.",
				parameters: {
					type: "object",
					properties: {
						name: { type: "string", description: "A short name, shown in the schedules list." },
						prompt: { type: "string", description: "What to send at each run." },
						mode: {
							type: "string",
							enum: ["continue", "new", "dedicated"],
							description:
								"continue: post into this conversation (default). new: a new conversation each run. dedicated: one conversation of its own for this schedule, reused every run.",
						},
						permissionMode: {
							type: "string",
							enum: ["ask", "allow"],
							description:
								"ask (default): a scheduled run refuses every tool that needs approval. allow: such tools " +
								"run as they would for the person, only if their approval setting is always allow.",
						},
						recurrence: {
							type: "object",
							description:
								"When it runs. One of: {type:'daily', at:'09:00'}, {type:'weekdays', at:'09:00'}, " +
								"{type:'weekly', day:0-6 (0 is Sunday), at:'16:00'}, {type:'hours', every:N}, " +
								"{type:'cron', expr:'0 9 * * 1-5'}. No faster than every 15 minutes.",
						},
						timezone: {
							type: "string",
							description:
								"The IANA timezone the times are in: the person's, from the current-time line.",
						},
						maxOccurrences: {
							type: "integer",
							description:
								"Stop after this many runs (for example 1 for a one-time reminder). Omit to repeat.",
						},
					},
					required: ["name", "prompt", "recurrence", "timezone"],
				},
			},
		},
		completeArgs(args) {
			const parsed = parseScheduleToolArgs(args, defaults);
			return parsed.ok ? { ...args, timezone: parsed.value.timezone } : args;
		},
		async execute(args, ctx) {
			const parsed = parseScheduleToolArgs(args, defaults);
			if (!parsed.ok) return { error: parsed.error };
			// Fail closed: only a call the approval gate cleared makes anything.
			if (!ctx.cleared) {
				return {
					error: "A schedule is created only when the person confirms it on the approval card.",
				};
			}
			const { conversationId } = ctx;
			if (!conversationId) return { error: "There is no conversation to schedule from." };
			try {
				const made = await createScheduleFromChat({
					args,
					conversationId,
					userId: ctx.userId,
					token: await tokenNow(defaults.token, ctx.freshToken),
					sessionId: ctx.sessionId,
					confirmed: ctx.cleared === "person",
					...(defaults.runOf ? { runOf: defaults.runOf } : {}),
				});
				return "error" in made ? made : { resultText: made.text };
			} catch (err) {
				return { error: err instanceof Error ? err.message : String(err) };
			}
		},
	};
}

/** The creations in flight, by user: the limits are counted and then used, one at a time. */
const creating = new Map<string, Promise<unknown>>();

function oneAtATime<T>(key: string, run: () => Promise<T>): Promise<T> {
	const result = (creating.get(key) ?? Promise.resolve()).then(run);
	const tail: Promise<void> = result
		.then(
			() => undefined,
			() => undefined
		)
		.then(() => {
			if (creating.get(key) === tail) creating.delete(key);
		});
	creating.set(key, tail);
	return result;
}

interface CreateFromChat {
	args: Record<string, unknown>;
	conversationId: ObjectId;
	userId: ObjectId | undefined;
	/** The person's own session token: the key a chat schedule runs with is made with it. */
	token: string | undefined;
	/**
	 * The session whose sign-in is judged: an app's by its own, never a web one. A scheduled run's
	 * (`schedule:<id>`) names no session, so the user's newest sign-in is judged.
	 */
	sessionId?: string;
	/** A scheduled run is making it: the schedule it is a run of. */
	runOf?: string;
	/** The person confirmed it on a card, rather than their settings letting it run. */
	confirmed: boolean;
}

/**
 * The call was cleared: make the schedule, as the person, from the conversation it
 * was asked in. Returns the text the model reads next, or why it could not.
 */
export async function createScheduleFromChat(
	input: CreateFromChat
): Promise<{ text: string } | { error: string }> {
	const { userId } = input;
	if (!userId) return { error: "Scheduling needs a signed-in account." };
	return oneAtATime(userId.toString(), () => createOne({ ...input, userId }));
}

async function createOne(
	input: CreateFromChat & { userId: ObjectId }
): Promise<{ text: string } | { error: string }> {
	// The same gates as the schedules API: the switch, and a sign-in within the 7-day window.
	if (!schedulesEnabled()) return { error: "Scheduled actions are switched off here." };
	const fresh = await userSignInFresh(input.userId, input.sessionId);
	if (!fresh) {
		return {
			error:
				"The person's sign-in is older than 7 days: they need to sign in again before a schedule can be made.",
		};
	}
	const proposal = parseScheduleToolArgs(input.args, {});
	if (!proposal.ok) return { error: proposal.error };
	const { value } = proposal;
	const conversation = await collections.conversations.findOne(
		{ _id: input.conversationId, userId: await ownerFilterValue(input.userId) },
		{ projection: { title: 1, toolApprovalOverride: 1 } }
	);
	if (!conversation) return { error: "The conversation this was proposed in is gone." };

	// Never looser than the person's setting, nor than this conversation's own policy.
	const userPolicy = await userApprovalPolicy(input.userId);
	const conversationPolicy = conversation.toolApprovalOverride ?? userPolicy;
	const permissionMode = clampSchedulePermission(
		clampSchedulePermission(value.permissionMode ?? "ask", userPolicy),
		conversationPolicy
	);
	if (input.runOf) {
		const own = await getSchedule(input.userId, input.runOf).catch(() => null);
		// Gone, or switched off meanwhile by the user: its run makes nothing.
		if (!own || (!own.enabled && !offByCapOnly(own))) {
			return { error: "The schedule of this run is switched off, so it cannot make another." };
		}
		if (own.createdBy && own.createdBy.kind !== "person" && own.createdBy.byRunOf) {
			return { error: "A schedule that a scheduled run made cannot make further schedules." };
		}
		const fromRuns = await collections.schedules.countDocuments({
			userId: await ownerFilterValue(input.userId),
			enabled: true,
			"createdBy.byRunOf": input.runOf,
		});
		if (fromRuns >= MAX_ACTIVE_PER_SCHEDULE_RUNS) {
			return {
				error: `Runs of this schedule already have ${MAX_ACTIVE_PER_SCHEDULE_RUNS} running schedules. The user can delete or switch one off under Schedules.`,
			};
		}
	}
	const active = await collections.schedules.countDocuments({
		userId: await ownerFilterValue(input.userId),
		enabled: true,
		"createdBy.kind": "chat",
		"createdBy.conversationId": input.conversationId.toString(),
	});
	if (active >= MAX_ACTIVE_PER_CONVERSATION) {
		return {
			error: `This conversation already has ${MAX_ACTIVE_PER_CONVERSATION} running schedules made by the assistant. Ask the person to delete or switch one off under Schedules first.`,
		};
	}
	const lately = await collections.schedules.countDocuments({
		userId: await ownerFilterValue(input.userId),
		"createdBy.kind": "chat",
		createdAt: { $gte: new Date(Date.now() - 3600_000) },
	});
	if (lately >= MAX_ASSISTANT_SCHEDULES_PER_HOUR) {
		return { error: "The assistant has made many schedules in the last hour. Try again later." };
	}
	try {
		const schedule = await createSchedule(
			input.userId,
			{
				name: value.name,
				kind: "chat",
				prompt: value.prompt,
				recurrence: value.recurrence,
				timezone: value.timezone,
				target: {
					mode: value.mode,
					conversationId: input.conversationId.toString(),
					permissionMode,
				},
				...(value.maxOccurrences !== undefined ? { maxOccurrences: value.maxOccurrences } : {}),
			},
			{
				createdBy: {
					kind: "chat",
					conversationId: input.conversationId.toString(),
					title: conversation.title,
					...(input.runOf ? { byRunOf: input.runOf } : {}),
				},
				token: input.token,
				// The assistant wrote the text, whether or not the person confirmed it.
				promptWrittenBy: "chat",
			}
		);
		const next = schedule.nextRunAt ? runStamp(schedule.nextRunAt, schedule.timezone) : null;
		return {
			text:
				(input.confirmed ? "The person confirmed. " : "") +
				`Created the schedule "${schedule.name}"` +
				(input.confirmed ? "" : " without asking, as the person's settings allow") +
				": " +
				`${recurrenceText(schedule.recurrence).toLowerCase()} (${schedule.timezone})` +
				`${next ? `, first run ${next}` : ""}. ` +
				(permissionMode === "allow"
					? "Its runs may use tools that need approval. "
					: "Its runs refuse tools that need approval. ") +
				"They can change, switch off or delete it under Schedules.",
		};
	} catch (err) {
		if (err instanceof ScheduleError) return { error: err.message };
		throw err;
	}
}
