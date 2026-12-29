/** Shapes and lists of the settings of agents (`/api/v3/agents`). */
import { ObjectId } from "mongodb";
import { z } from "zod";
import type { reviewLogEntrySchema } from "#lib/api/v3/agentSettings.ts";
import { listReviewLog } from "#lib/server/agentReview.ts";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { AgentReviewLogEntry, ReviewOutcome } from "#lib/types/AgentReview.ts";
import type { DelegateProfiles, PermissionClass } from "#lib/types/machineProtocol.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { ApiProblem } from "./problem.ts";

export const toProfiles = ({ default: name, profiles }: DelegateProfiles) => ({
	defaultProfile: name,
	profiles: profiles.map((p) => ({
		name: p.name,
		modelId: p.model,
		...(p.plugins && p.plugins.length > 0 ? { plugins: p.plugins } : {}),
	})),
});

const position = z.object({ t: z.number().int(), id: z.string().regex(/^[0-9a-f]{24}$/) });

function toEntry(e: AgentReviewLogEntry): z.input<typeof reviewLogEntrySchema> {
	return {
		id: String(e._id),
		time: e.time.toISOString(),
		computerId: e.deviceId,
		computerName: e.machine,
		agentId: e.sessionId,
		class: e.class,
		summary: e.summary,
		probability: e.probability,
		outcome: e.outcome,
		reason: e.reason,
		applied: e.applied,
		modelId: e.modelId,
	};
}

export async function reviewLogPage(
	userId: ObjectId,
	query: {
		cursor?: string;
		limit: number;
		onComputerId?: string;
		outcome?: ReviewOutcome;
		class?: string;
	}
) {
	const after = query.cursor ? decodeCursor("review-log", position, query.cursor) : undefined;
	const { onComputerId } = query;
	if (onComputerId !== undefined) {
		// One of the user's own, removed ones included: their log stays.
		const own =
			ObjectId.isValid(onComputerId) &&
			(await collections.codeDevices.countDocuments({
				_id: new ObjectId(onComputerId),
				userId: await ownerFilterValue(userId),
			}));
		if (!own) throw new ApiProblem("not_found", "No such computer.");
	}
	const { entries, next } = await listReviewLog({
		userId,
		deviceId: onComputerId,
		outcome: query.outcome,
		class: query.class as PermissionClass | undefined,
		after: after && { time: new Date(after.t), id: new ObjectId(after.id) },
		limit: query.limit,
	});
	const last = entries.at(-1);
	return {
		items: entries.map(toEntry),
		nextCursor:
			next && last
				? encodeCursor("review-log", position, { t: last.time.getTime(), id: String(last._id) })
				: null,
	};
}
