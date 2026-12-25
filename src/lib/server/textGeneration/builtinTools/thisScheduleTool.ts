import { z } from "zod";
import {
	MAX_NOTE_LENGTH,
	MAX_REASON_LENGTH,
	planAgain,
	resolveAgainAt,
	stopByRun,
} from "#lib/server/schedules/again.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { runStamp } from "#lib/server/schedules/runHeader.ts";
import { getSchedule, ScheduleError } from "#lib/server/schedules/store.ts";
import type { BuiltinTool } from "./types";

/**
 * `this_schedule`: a scheduled run plans one more check of its own schedule, or stops it
 * (`schedules/again.ts`). Offered only in a scheduled run, for that run's schedule, which the
 * arguments cannot name. No approval in any mode: it reaches nothing else and widens nothing.
 */
export const THIS_SCHEDULE_TOOL_NAME = "this_schedule";

const inputSchema = z.object({
	action: z.enum(["check_again", "stop"]),
	in_minutes: z.number().int().nullish(),
	at: z.string().nullish(),
	note: z.string().nullish(),
	reason: z.string().nullish(),
});

export function createThisScheduleTool({ scheduleId }: { scheduleId: string }): BuiltinTool {
	return {
		name: THIS_SCHEDULE_TOOL_NAME,
		definition: {
			type: "function",
			function: {
				name: THIS_SCHEDULE_TOOL_NAME,
				description:
					"Act on the schedule this run belongs to. `check_again` plans one extra run of it later: " +
					"use it only when what you were asked to watch or finish is not finished yet, and choose " +
					"the longest wait that makes sense. `stop` switches the schedule off: use it only when " +
					"its job is done for good. If neither applies, do not call this: the schedule carries on " +
					"as its timetable says.",
				parameters: {
					type: "object",
					properties: {
						action: { type: "string", enum: ["check_again", "stop"] },
						in_minutes: {
							type: "integer",
							description:
								"check_again: how long to wait, from 15 minutes to 30 days. Give this or `at`.",
						},
						at: {
							type: "string",
							description:
								"check_again: the time instead, like 2026-03-01T14:30, read in the schedule's timezone.",
						},
						note: {
							type: "string",
							description: `check_again: what the next run should know, at most ${MAX_NOTE_LENGTH} characters.`,
						},
						reason: {
							type: "string",
							description: `stop: why, shown to the user, at most ${MAX_REASON_LENGTH} characters.`,
						},
					},
					required: ["action"],
				},
			},
		},
		async execute(args, ctx) {
			const parsed = inputSchema.safeParse(args);
			if (!parsed.success) return { error: "Say which action: check_again or stop." };
			const { userId } = ctx;
			if (!userId) return { error: "Scheduling needs a signed-in account." };
			if (!schedulesEnabled()) return { error: "Scheduled actions are switched off here." };
			const input = parsed.data;
			try {
				if (input.action === "stop") {
					const stopped = await stopByRun(userId, scheduleId, input.reason ?? undefined);
					return {
						resultText: `The schedule "${stopped.name}" is switched off. The user can switch it on again under Schedules.`,
					};
				}
				const { timezone } = await getSchedule(userId, scheduleId);
				const at = resolveAgainAt(
					{
						...(input.in_minutes != null ? { inMinutes: input.in_minutes } : {}),
						...(input.at ? { at: input.at } : {}),
					},
					timezone
				);
				const planned = await planAgain(userId, scheduleId, {
					at,
					...(input.note ? { note: input.note } : {}),
				});
				return {
					resultText: `Planned an extra check of "${planned.name}" for ${runStamp(at, timezone)} (${timezone}).`,
				};
			} catch (err) {
				if (err instanceof ScheduleError) return { error: err.message };
				throw err;
			}
		},
	};
}
