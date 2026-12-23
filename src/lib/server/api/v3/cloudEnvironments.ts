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
	stopFor,
	type CloudErrorCode,
} from "#lib/server/code/cloud/environments.ts";
import type { EnvironmentView } from "#lib/types/CloudEnvironment.ts";
import { ApiProblem } from "./problem.ts";

const CODES: Record<CloudErrorCode, ErrorCode> = {
	login_required: "unauthenticated",
	bad_name: "invalid_request",
	none: "not_found",
	not_available: "cloud_environments_unavailable",
	not_deployed: "cloud_environments_unavailable",
	limit: "limit_reached",
	environment_busy: "conflict",
	sign_in_again: "conflict",
	disk_full: "conflict",
	capacity: "unavailable",
	not_configured: "unavailable",
	runsc_unavailable: "unavailable",
	manager_unavailable: "unavailable",
	manager_error: "upstream_error",
	// The container's own exchanges, which have no v3 form.
	refused: "forbidden",
};

function problem(err: CloudError): ApiProblem {
	const code = CODES[err.code];
	return new ApiProblem(code, err.message, {
		...(code === "invalid_request" ? { fields: ["body.name"] } : {}),
		// One code for several causes: an app that treats them apart reads which.
		...(code === "conflict" || code === "unavailable" ? { details: { reason: err.code } } : {}),
	});
}

async function translated<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (err) {
		throw err instanceof CloudError ? problem(err) : err;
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

function toItem({ deviceId, machine, ...view }: EnvironmentView): CloudEnvironmentItem {
	return { ...view, computerId: deviceId, ...(machine ? { machine } : {}) };
}

/** Signed out is refused before this; only an instance without sign-in has no user here. */
function userIdOf(locals: App.Locals) {
	if (!locals.user) throw new ApiProblem("forbidden", "Login required");
	return locals.user._id;
}

export async function listCloudEnvironments(locals: App.Locals): Promise<CloudEnvironmentList> {
	const { enabled, reason, gatewayAccess, limit, used, environments } = await translated(
		availabilityFor(userIdOf(locals), { live: true })
	);
	return {
		enabled,
		reason,
		gatewayAccess,
		limit,
		used,
		environments: environments.map(toItem),
	};
}

export const createCloudEnvironment = async (locals: App.Locals, name?: string) =>
	toItem(await translated(createFor(userIdOf(locals), name)));

export const renameCloudEnvironment = async (locals: App.Locals, id: string, name: string) =>
	toItem(await translated(renameFor(userIdOf(locals), id, name)));

export const startCloudEnvironment = async (locals: App.Locals, id: string) =>
	toItem(await translated(startFor(userIdOf(locals), id)));

export const stopCloudEnvironment = async (locals: App.Locals, id: string) =>
	toItem(await translated(stopFor(userIdOf(locals), id)));

export const deleteCloudEnvironment = (locals: App.Locals, id: string) =>
	translated(deleteFor(userIdOf(locals), id));
