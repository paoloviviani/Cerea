import {
	listComputersEndpoint,
	removeComputerEndpoint,
	updateComputerEndpoint,
} from "#lib/api/v3/computers.ts";
import {
	apiComputers,
	computersCaller,
	removeComputer,
	updateComputer,
} from "#lib/server/api/v3/computers.ts";
import { apiMethodNotAllowed, apiRoute, requireRecentSignIn } from "#lib/server/api/v3/route.ts";

const before = async ({ locals }: { locals: App.Locals }) => void (await computersCaller(locals));

export const GET = apiRoute(listComputersEndpoint, ({ locals, query }) =>
	apiComputers(locals, query)
);

export const PATCH = apiRoute(
	updateComputerEndpoint,
	({ locals, body }) => {
		// What gives the computer or the reviewer more to do; taking away does not ask.
		if (body.agents === true || body.neverReview === false) requireRecentSignIn(locals);
		return updateComputer(locals, body);
	},
	{ before }
);

export const DELETE = apiRoute(removeComputerEndpoint, async ({ locals, query }) => {
	await removeComputer(locals, query.id);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
