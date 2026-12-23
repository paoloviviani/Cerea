/**
 * `/api/v3/cloud-environments` over the functions the old routes call
 * (`server/code/cloud/environments.ts`), which write the audit rows.
 */
import type { CloudEnvironmentItem, CloudEnvironmentList } from "#lib/api/v3/cloudEnvironments.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import {
	CloudError,
	availabilityFor,
	createFor,
	deleteFor,
	renameFor,
	startFor,
	statusFor,
	stopFor,
	type CloudErrorCode,
} from "#lib/server/code/cloud/environments.ts";
import type { EnvironmentView } from "#lib/types/CloudEnvironment.ts";
import { ApiProblem } from "./problem.ts";
import { isWebSession } from "./serialize/web.ts";

const CODES: Record<CloudErrorCode, ErrorCode> = {
	login_required: "unauthenticated",
	bad_name: "invalid_request",
	none: "not_found",
	not_available: "cloud_environments_unavailable",
	not_deployed: "cloud_environments_unavailable",
	limit: "limit_reached",
	environment_busy: "conflict",
	delete_pending: "conflict",
	machine_gone: "gone",
	sign_in_again: "conflict",
	disk_full: "conflict",
	capacity: "unavailable",
	// Not something waiting mends: the operator has to finish setting it up.
	not_configured: "cloud_environments_unavailable",
	runsc_unavailable: "unavailable",
	manager_unavailable: "unavailable",
	manager_error: "upstream_error",
	// The container's own exchanges, which have no v3 form.
	refused: "forbidden",
};

// Where the server's own sentence speaks of how it is built, what an app's user reads. The web
// interface keeps the sentence its users know.
const DETAILS: Partial<Record<CloudErrorCode, string>> = {
	not_configured: "Cloud environments are not fully set up on this server.",
	runsc_unavailable: "Cloud environments cannot run safely on this server right now.",
	manager_unavailable:
		"The server that hosts cloud environments is not available right now. Try again in a few minutes.",
	manager_error: "The server that hosts cloud environments could not do that. Try again.",
};
const REASONS: Partial<Record<CloudErrorCode, string>> = {
	runsc_unavailable: "host_unsafe",
	manager_unavailable: "host_unavailable",
};

function problem(err: CloudError, web: boolean): ApiProblem {
	const code = CODES[err.code];
	return new ApiProblem(code, (!web && DETAILS[err.code]) || err.message, {
		...(code === "invalid_request" ? { fields: ["body.name"] } : {}),
		// One code for several causes: an app that treats them apart reads which.
		...(code === "conflict" || code === "unavailable"
			? { details: { reason: REASONS[err.code] ?? err.code } }
			: {}),
	});
}

async function translated<T>(locals: App.Locals, work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (err) {
		throw err instanceof CloudError ? problem(err, isWebSession(locals)) : err;
	}
}

// Every field of the old view is sent, so that a new one fails `npm run check`.
type AssertNever<T extends never> = T;
export type EnvironmentIsMapped = AssertNever<
	Exclude<keyof EnvironmentView, keyof CloudEnvironmentItem | "deviceId">
>;
export type MachineIsMapped = AssertNever<
	Exclude<
		keyof NonNullable<EnvironmentView["machine"]>,
		keyof NonNullable<CloudEnvironmentItem["machine"]>
	>
>;

function toItem(
	locals: App.Locals,
	{ deviceId, machine, error, ...view }: EnvironmentView
): CloudEnvironmentItem {
	return {
		...view,
		// Only a delete that did not finish leaves one.
		error:
			error &&
			(isWebSession(locals) ? error : "Deleting this environment did not finish. Delete it again."),
		computerId: deviceId,
		...(machine ? { machine } : {}),
	};
}

/** A request with no user is refused before this: every endpoint here needs a recent sign-in. */
function userIdOf(locals: App.Locals) {
	if (!locals.user) throw new ApiProblem("forbidden", "Login required");
	return locals.user._id;
}

export async function listCloudEnvironments(locals: App.Locals): Promise<CloudEnvironmentList> {
	const { enabled, reason, manager, gatewayAccess, limit, used, environments } = await translated(
		locals,
		availabilityFor(userIdOf(locals), { live: true })
	);
	return {
		enabled,
		// A manager still reading its machines back refuses a create and a start.
		hostAvailable: manager?.reachable === true && manager.ready,
		reason,
		gatewayAccess,
		limit,
		used,
		environments: environments.map((view) => toItem(locals, view)),
	};
}

export const createCloudEnvironment = async (locals: App.Locals, name?: string) =>
	toItem(locals, await translated(locals, createFor(userIdOf(locals), name)));

export async function renameCloudEnvironment(locals: App.Locals, id: string, name: string) {
	const userId = userIdOf(locals);
	await translated(locals, renameFor(userId, id, name));
	// The old route answers without asking the host; an app shows the state it is given.
	return toItem(locals, await translated(locals, statusFor(userId, id, { timeoutMs: 5_000 })));
}

export const startCloudEnvironment = async (locals: App.Locals, id: string) =>
	toItem(locals, await translated(locals, startFor(userIdOf(locals), id)));

export const stopCloudEnvironment = async (locals: App.Locals, id: string) =>
	toItem(locals, await translated(locals, stopFor(userIdOf(locals), id)));

export const deleteCloudEnvironment = (locals: App.Locals, id: string) =>
	translated(locals, deleteFor(userIdOf(locals), id));
