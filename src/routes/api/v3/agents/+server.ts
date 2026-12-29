import {
	deleteAgentEndpoint,
	listAgentsEndpoint,
	startAgentEndpoint,
	UPDATE_FIELDS,
	updateAgentEndpoint,
} from "#lib/api/v3/agentSessions.ts";
import { agentFeedStates } from "#lib/server/code/agentFeed.ts";
import { deleteCodeSessionForPanel } from "#lib/server/code/deleteSession.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { resolveWorkspace } from "#lib/server/code/panel/lookup.ts";
import {
	createSession,
	listSessions,
	renameSession,
	setPermissionMode,
	setSessionMode,
	setSessionModel,
} from "#lib/server/code/panel/sessions.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgent } from "#lib/server/api/v3/agentSessions.ts";
import { pageById } from "#lib/server/api/v3/arrayPage.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentsEndpoint,
	async ({ deviceId, link, query: { workspaceId, cursor, limit } }) => {
		if (workspaceId) await resolveWorkspace(link, workspaceId);
		const { sessions, partial } = await listSessions(link, workspaceId);
		const states = agentFeedStates(deviceId);
		const page = pageById(
			`agents:${deviceId}:${workspaceId ?? ""}`,
			sessions.map((session) => {
				const treeState = states.get(session.id);
				return { ...toAgent(session), ...(treeState ? { treeState } : {}) };
			}),
			(agent) => agent.id,
			{ cursor, limit }
		);
		return { ...page, complete: !partial };
	}
);

export const POST = agentRoute(startAgentEndpoint, async ({ device, deviceId, link, body }) => {
	const session = await createSession(link, deviceId, device, {
		workspaceId: body.workspaceId,
		provider: body.engineId,
		modeId: body.modeId ?? "plan",
		modelId: body.modelId,
		title: body.title,
		plugins: body.plugins,
	});
	return { agent: toAgent(session) };
});

export const PATCH = agentRoute(
	updateAgentEndpoint,
	async ({ event, device, deviceId, link, body }) => {
		const given = UPDATE_FIELDS.filter((field) => body[field] !== undefined);
		if (given.length !== 1) {
			const fields = given.length ? given : UPDATE_FIELDS;
			throw new ApiProblem(
				"invalid_request",
				"Send exactly one of name, mode, model, effort and permissions.",
				{ fields: fields.map((field) => `body.${field}`) }
			);
		}
		const sessionId = body.agentId;
		const { name, mode, model, effort, permissions } = body;
		if (name !== undefined) {
			await renameSession(link, sessionId, name);
		} else if (mode !== undefined) {
			await setSessionMode(event, link, deviceId, sessionId, mode);
		} else if (model !== undefined) {
			await setSessionModel(link, deviceId, device, sessionId, model);
		} else if (effort !== undefined) {
			await callOp(() => link.sessionSetEffort({ sessionId, effort }));
		} else if (permissions !== undefined) {
			await setPermissionMode(
				event,
				link,
				deviceId,
				sessionId,
				permissions === "auto" ? { mode: "ask", auto: true } : { mode: permissions }
			);
		}
		return undefined;
	}
);

export const DELETE = agentRoute(
	deleteAgentEndpoint,
	async ({ device, link, query: { agentId } }) => {
		await callOp(() => deleteCodeSessionForPanel(link, device, agentId));
		return undefined;
	}
);

export const fallback = apiMethodNotAllowed;
