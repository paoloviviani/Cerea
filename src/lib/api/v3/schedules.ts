/** Chats and agents on a timetable (`/api/v3/schedules`). */
import { z } from "zod";
import {
	MAX_NAME_LENGTH,
	MAX_OCCURRENCES,
	MAX_PROMPT_LENGTH,
	SCHEDULE_KINDS,
	SCHEDULE_RUN_STATUSES,
	type ScheduleRunStatus,
} from "#lib/types/Schedule.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

/** Text in a request whose values the schedule's own checks refuse in words. */
const oneOf = (values: readonly string[], description?: string) =>
	z.string().meta({
		"x-extensible-enum": [...values],
		description: [description, `One of: ${values.join(", ")}.`].filter(Boolean).join(" "),
	});

const scheduleId = z.string().min(1).max(64).describe("From `GET /schedules`.");

const recurrence = z
	.object({
		type: openEnum(
			["hours", "daily", "weekdays", "weekly", "cron"],
			"Which of the fields of the same name says when."
		),
		hours: z
			.object({ every: z.number().int().describe("Hours between runs, from 1 to 720.") })
			.optional(),
		daily: z.object({ at: z.string().describe("HH:MM, 24-hour.") }).optional(),
		weekdays: z.object({ at: z.string().describe("HH:MM, 24-hour. Monday to Friday.") }).optional(),
		weekly: z
			.object({
				day: z.number().int().describe("0 is Sunday, 6 is Saturday."),
				at: z.string().describe("HH:MM, 24-hour."),
			})
			.optional(),
		cron: z
			.object({
				expr: z
					.string()
					.describe(
						"Five fields: minute, hour, day, month, weekday. Runs 15 minutes apart or more."
					),
			})
			.optional(),
	})
	.describe("When it runs, in the schedule's timezone. Fill the one field that `type` names.")
	.meta({ id: "ScheduleRecurrence" });

const timezone = z.string().describe("An IANA zone, such as `Europe/Rome`.");

const chatMode = ["continue", "new", "dedicated"] as const;
const chatPermission = ["ask", "allow"] as const;
const sessionMode = ["new", "existing"] as const;
const agentPermission = ["deny", "ask", "allow"] as const;

const chatModeText =
	"`continue`: post into `conversationId`. `new`: a new chat each run. `dedicated`: one chat of its own for every run.";
const chatPermissionText =
	"Tools that need approval are refused (`ask`), or run as the user's settings allow (`allow`).";
const agentStep = ["allow", "session"] as const;
const agentPermissionText =
	"`allow` is Auto: routed by the user's approval settings. `step`, when present, says more.";
const agentStepText =
	"What `permissionMode` cannot say. `allow`: Allow, the agent does not ask (`permissionMode` is `allow`). `session`: with `sessionMode` `existing`, the session keeps its own step (`permissionMode` is `ask`). Beside any other `permissionMode` it is ignored. Absent: `permissionMode` is the step. An app that does not know this field shows `allow` or `ask`.";

const target = z
	.object({
		kind: openEnum(SCHEDULE_KINDS, "Which of the fields of the same name says where."),
		chat: z
			.object({
				mode: openEnum(chatMode, chatModeText),
				conversationId: z.string().optional().describe("With `continue`."),
				dedicatedConversationId: z
					.string()
					.optional()
					.describe("With `dedicated`: its chat, once the first run has made it."),
				model: z.string().optional().describe("Of the new chats."),
				projectId: z.string().optional().describe("Of the new chats."),
				permissionMode: openEnum(chatPermission, chatPermissionText),
			})
			.meta({ id: "ScheduleChatTarget" })
			.optional(),
		agent: z
			.object({
				computerId: z.string(),
				workspaceId: z.string(),
				sessionMode: openEnum(sessionMode, "A new session each run, or `agentId`."),
				agentId: z.string().optional().describe("With `existing`: the session."),
				engineId: z
					.string()
					.optional()
					.describe(
						"With `new`: the coding agent of each session, by its id in the engines list. It keeps it whatever the computer's default becomes. Absent only on an older schedule."
					),
				modeId: z.string().optional(),
				modelId: z.string().optional(),
				permissionMode: openEnum(agentPermission, agentPermissionText),
				step: openEnum(agentStep, agentStepText).optional(),
				names: z
					.object({
						computer: z.string(),
						workspace: z.string(),
						agent: z.string().optional(),
					})
					.meta({ id: "ScheduleAgentNames" })
					.describe("As last seen, to show while the computer is offline. May be empty."),
			})
			.meta({ id: "ScheduleAgentTarget" })
			.optional(),
	})
	.meta({ id: "ScheduleTarget" });

const newTarget = z
	.object({
		kind: z
			.enum(SCHEDULE_KINDS)
			.describe("A `chat`, or a coding `agent`: which of the two fields to fill."),
		chat: z
			.object({
				mode: oneOf(chatMode, chatModeText),
				conversationId: z
					.string()
					.optional()
					.describe(
						"With `continue`: the chat. Otherwise a chat to copy the model and project from."
					),
				model: z
					.string()
					.optional()
					.describe("For new chats; needed without a `conversationId` to copy it from."),
				projectId: z.string().optional().describe("For new chats."),
				permissionMode: oneOf(
					chatPermission,
					`${chatPermissionText} \`allow\` needs the user's \`toolApprovalPolicy\` to be \`always-allow\`. Left out: kept as it was, or that policy.`
				).optional(),
			})
			.meta({ id: "NewScheduleChatTarget" })
			.optional(),
		agent: z
			.object({
				computerId: z.string(),
				workspaceId: z.string(),
				sessionMode: oneOf(sessionMode, "A new session each run, or `agentId`."),
				agentId: z.string().optional().describe("With `existing`, and only then."),
				engineId: z
					.string()
					.optional()
					.describe(
						"With `new`: the coding agent of each session, by its id in the engines list. Left out, the one already stored for this computer, else the computer's default of this moment is stored."
					),
				modeId: z.string().optional(),
				modelId: z.string().optional(),
				permissionMode: oneOf(agentPermission, agentPermissionText),
				step: oneOf(
					agentStep,
					`${agentStepText} Left out: no step, so saving a target without it takes away Allow (back to Auto) or the session's own (back to Ask).`
				).optional(),
				names: z
					.object({ workspace: z.string().optional(), agent: z.string().optional() })
					.meta({ id: "NewScheduleAgentNames" })
					.optional()
					.describe("Kept only when the computer is offline and cannot be asked."),
			})
			.meta({ id: "NewScheduleAgentTarget" })
			.optional(),
	})
	.describe("What it runs. Fill the one field that `kind` names.")
	.meta({ id: "NewScheduleTarget" });

const createdBy = z
	.object({
		kind: openEnum(["chat", "agent"], "Which of the fields of the same name says who."),
		chat: z
			.object({ conversationId: z.string(), title: z.string() })
			.meta({ id: "ScheduleCreatedByChat" })
			.optional(),
		agent: z
			.object({
				computerId: z.string(),
				workspaceId: z.string(),
				agentId: z.string(),
				title: z.string(),
			})
			.meta({ id: "ScheduleCreatedByAgent" })
			.optional(),
	})
	.meta({ id: "ScheduleCreatedBy" });

const runStatus = openEnum(SCHEDULE_RUN_STATUSES as [ScheduleRunStatus, ...ScheduleRunStatus[]]);

const schedule = z
	.object({
		id: z.string(),
		name: z.string(),
		target,
		targetLabel: z.string().describe("Where it runs, in words to show."),
		prompt: z.string(),
		recurrence,
		timezone,
		enabled: z.boolean(),
		disabledReason: z
			.string()
			.optional()
			.describe("Why the server switched it off, in words to show."),
		accessIssue: z
			.string()
			.optional()
			.describe("Why an enabled schedule cannot run now, in words to show."),
		nextRunAt: z.string().nullable().describe("Null when it is off."),
		again: z
			.object({
				at: z.string(),
				note: z.string().optional().describe("What the run that planned it left for it."),
			})
			.meta({ id: "SchedulePlannedRun" })
			.optional()
			.describe("One extra run that a run planned."),
		lastRunAt: z.string().optional(),
		lastStatus: runStatus.optional(),
		maxOccurrences: z.number().int().optional().describe("It switches off after this many runs."),
		firedCount: z.number().int().describe("Timetabled runs so far."),
		createdBy: createdBy.optional().describe("Only when an assistant made it."),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.meta({ id: "Schedule" });

const run = z
	.object({
		id: z.string(),
		scheduleId: z.string(),
		scheduledFor: z.string().describe("When it was due."),
		firedAt: z.string(),
		status: runStatus,
		trigger: openEnum(["schedule", "manual", "again"]),
		detail: z.string().optional().describe("What happened, in words to show."),
		result: z
			.object({
				kind: openEnum(["chat", "agent"], "Which of the fields of the same name says where."),
				label: z.string().optional().describe("Its title."),
				chat: z.object({ conversationId: z.string() }).meta({ id: "ScheduleRunChat" }).optional(),
				agent: z
					.object({ computerId: z.string(), workspaceId: z.string(), agentId: z.string() })
					.meta({ id: "ScheduleRunAgent" })
					.optional(),
			})
			.meta({ id: "ScheduleRunResult" })
			.optional()
			.describe("Where the run's output is."),
	})
	.meta({ id: "ScheduleRun" });

export type ScheduleItem = z.input<typeof schedule>;
export type ScheduleRunItem = z.input<typeof run>;
export type NewScheduleTarget = z.output<typeof newTarget>;
export type ScheduleRecurrence = z.output<typeof recurrence>;

const name = z.string().describe(`At most ${MAX_NAME_LENGTH} characters.`);
const prompt = z.string().describe(`What each run sends. At most ${MAX_PROMPT_LENGTH} characters.`);
const maxOccurrences = z
	.number()
	.int()
	.min(1)
	.max(MAX_OCCURRENCES)
	.nullable()
	.describe(`Switch off after this many runs, from 1 to ${MAX_OCCURRENCES}; null for no limit.`);

const common = { area: "schedules", access: "user", recentSignIn: true } as const;
/** Scheduled actions are off, or there is no such schedule among those the user can see. */
const MISSING = ["not_found"] as const;

export const listSchedulesEndpoint = defineEndpoint({
	...common,
	name: "listSchedules",
	method: "GET",
	path: "/api/v3/schedules",
	summary:
		"The user's schedules, oldest first. Those of coding agents are left out for a user without agents (`me.features.agentSchedules`).",
	errors: MISSING,
	response: z.object({
		items: z.array(schedule),
		maxSchedules: z.number().int().describe("How many the user may have."),
	}),
});

export const getScheduleEndpoint = defineEndpoint({
	...common,
	name: "getSchedule",
	method: "GET",
	path: "/api/v3/schedules/detail",
	summary: "One schedule.",
	query: z.object({ scheduleId }),
	errors: MISSING,
	response: schedule,
});

export const createScheduleEndpoint = defineEndpoint({
	...common,
	name: "createSchedule",
	method: "POST",
	path: "/api/v3/schedules",
	summary:
		"Make a schedule. `conflict`: a chat one cannot be switched on until the user signs in again; `detail` says so. `not_found` also: scheduled actions are off, or coding agents are not for this user.",
	body: z.object({
		name,
		target: newTarget,
		prompt,
		recurrence,
		timezone: timezone.optional().describe("An IANA zone, such as `Europe/Rome`. UTC if left out."),
		enabled: z.boolean().optional().describe("On if left out."),
		maxOccurrences: maxOccurrences.optional(),
	}),
	status: 201,
	errors: [...MISSING, "conflict", "limit_reached"],
	response: schedule,
});

export const updateScheduleEndpoint = defineEndpoint({
	...common,
	name: "updateSchedule",
	method: "PATCH",
	path: "/api/v3/schedules",
	summary:
		"Change a schedule: only the fields sent. `target` and `recurrence` are replaced whole, and `target.kind` cannot change. `conflict` as when making one.",
	body: z.object({
		scheduleId,
		name: name.optional(),
		target: newTarget.optional(),
		prompt: prompt.optional(),
		recurrence: recurrence.optional(),
		timezone: timezone.optional(),
		enabled: z.boolean().optional(),
		maxOccurrences: maxOccurrences.optional(),
	}),
	errors: [...MISSING, "conflict"],
	response: schedule,
});

export const deleteScheduleEndpoint = defineEndpoint({
	...common,
	name: "deleteSchedule",
	method: "DELETE",
	path: "/api/v3/schedules",
	summary: "Delete a schedule.",
	query: z.object({ scheduleId }),
	status: 204,
	errors: MISSING,
	response: z.undefined(),
});

export const runScheduleEndpoint = defineEndpoint({
	...common,
	name: "runSchedule",
	method: "POST",
	path: "/api/v3/schedules/run",
	summary:
		"Run it now; the timetable stays. The answer is the run, which may say it was skipped or failed. `conflict`: a run of it is already starting.",
	body: z.object({ scheduleId }),
	errors: [...MISSING, "conflict"],
	response: run,
});

export const listScheduleRunsEndpoint = defineEndpoint({
	...common,
	name: "listScheduleRuns",
	method: "GET",
	path: "/api/v3/schedules/runs",
	summary: "What a schedule did, newest first, the skipped and missed included.",
	query: z.object({ scheduleId, ...pageQuery(50, 100) }),
	errors: [...MISSING, "invalid_cursor"],
	response: pageOf(run),
});

export const previewScheduleEndpoint = defineEndpoint({
	...common,
	name: "previewSchedule",
	method: "POST",
	path: "/api/v3/schedules/preview",
	summary:
		"The next three run times of a timetable. Nothing is stored. A timetable that is refused is `invalid_request`, `detail` saying why.",
	body: z.object({ recurrence, timezone }),
	errors: MISSING,
	response: z.object({
		description: z.string().describe("The timetable in words."),
		next: z.array(z.string()),
	}),
});

export const getScheduleAccessEndpoint = defineEndpoint({
	...common,
	recentSignIn: false,
	name: "getScheduleAccess",
	method: "GET",
	path: "/api/v3/schedules/access",
	summary: "Whether scheduled chats can run while the user is away.",
	errors: [],
	response: z.object({
		required: z.boolean().describe("This server needs access from the user for that."),
		granted: z.boolean().describe("Signing in gave it."),
		active: z.boolean().describe("Same as `granted`; kept for older clients."),
		chatSchedules: z.number().int().describe("How many chat schedules there are."),
	}),
});

export const scheduleEndpoints: readonly Endpoint[] = [
	listSchedulesEndpoint,
	getScheduleEndpoint,
	createScheduleEndpoint,
	updateScheduleEndpoint,
	deleteScheduleEndpoint,
	runScheduleEndpoint,
	listScheduleRunsEndpoint,
	previewScheduleEndpoint,
	getScheduleAccessEndpoint,
];
