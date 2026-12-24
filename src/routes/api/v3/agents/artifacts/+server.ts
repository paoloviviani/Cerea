import { copyAgentArtifactEndpoint, listAgentArtifactsEndpoint } from "#lib/api/v3/artifacts.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { agentArtifactOut } from "#lib/server/api/v3/artifacts.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { copyShown } from "#lib/server/code/panel/artifacts.ts";
import { listScopeFiles, validRelPath } from "#lib/server/transfer/fileRegistry.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";

export const GET = agentRoute(
	listAgentArtifactsEndpoint,
	async ({ locals, device, deviceId, query: { sessionId, cursor, limit } }) => {
		const files = await listScopeFiles(device.userId, {
			kind: "agentSession",
			deviceId,
			sessionId,
		});
		const page = pageOfArray(
			`agent-artifacts:${deviceId}:${sessionId}`,
			files,
			(file) => file._id.toHexString(),
			{ cursor, limit }
		);
		return {
			computerName: device.name,
			nextCursor: page.nextCursor,
			items: page.items.map((file) => agentArtifactOut(file, isWebSession(locals))),
		};
	},
	// The copies are Cerea's own: they are read whatever became of the computer.
	{ anyStatus: true }
);

export const POST = agentRoute(
	copyAgentArtifactEndpoint,
	async ({ event, device, body: { computerId: _, ...shown } }) => {
		if (!validRelPath(shown.path)) {
			throw new ApiProblem("invalid_request", "The path is not one of the workspace's.", {
				fields: ["body.path"],
			});
		}
		const outcome = await copyShown(event, device, shown);
		return outcome.copied
			? { copied: true, artifact: agentArtifactOut(outcome.file, isWebSession(event.locals)) }
			: outcome;
	}
);

export const fallback = apiMethodNotAllowed;
