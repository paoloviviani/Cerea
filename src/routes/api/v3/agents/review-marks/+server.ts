import {
	listAgentReviewMarksEndpoint,
	saveAgentReviewMarkEndpoint,
} from "#lib/api/v3/agentSessions.ts";
import { listReviewMarks, saveReviewMark } from "#lib/server/code/reviewMarks.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentReviewMarksEndpoint,
	async ({ device, deviceId, query: { agentId, turn, cursor, limit } }) => {
		const marks = await listReviewMarks(device.userId, deviceId, agentId, turn);
		const items = Object.entries(marks)
			.map(([path, mark]) => ({ path, ...mark }))
			.sort((a, b) => (a.path < b.path ? -1 : 1));
		return pageOfArray(
			`agent-review-marks:${deviceId}:${agentId}:${turn}`,
			items,
			(mark) => mark.path,
			{ cursor, limit }
		);
	}
);

export const PUT = agentRoute(saveAgentReviewMarkEndpoint, async ({ device, deviceId, body }) => {
	const { computerId: _, agentId, ...mark } = body;
	if (!(await saveReviewMark(device.userId, deviceId, agentId, mark))) {
		throw new ApiProblem(
			"limit_reached",
			"This session already holds as many review marks as it may."
		);
	}
	return undefined;
});

export const fallback = apiMethodNotAllowed;
