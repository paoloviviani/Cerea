import {
	getAgentConnectorsEndpoint,
	updateAgentConnectorsEndpoint,
} from "#lib/api/v3/agentSettings.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import {
	getUserList,
	listChoices,
	SessionConnectorsError,
	setUserList,
} from "#lib/server/code/sessionConnectors.ts";
import type { ObjectId } from "mongodb";

const userOf = (locals: App.Locals): ObjectId => {
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	return locals.user._id;
};

export const GET = apiRoute(
	getAgentConnectorsEndpoint,
	async ({ locals }) => {
		const userId = userOf(locals);
		const [choices, list] = await Promise.all([listChoices(userId), getUserList(userId)]);
		return {
			options: choices.options,
			computers: choices.computers.map(({ deviceId, ...computer }) => ({
				...computer,
				computerId: deviceId,
			})),
			selected: list.keys,
			appsToo: list.appsToo,
		};
	},
	{ before: requireAgents }
);

export const PATCH = apiRoute(
	updateAgentConnectorsEndpoint,
	async ({ locals, body }) => {
		try {
			const list = await setUserList(userOf(locals), body);
			return { selected: list.keys, appsToo: list.appsToo };
		} catch (err) {
			if (err instanceof SessionConnectorsError) {
				throw new ApiProblem("invalid_request", err.message);
			}
			throw err;
		}
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
