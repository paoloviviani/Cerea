/**
 * The browser's side of the cloud environments (ADR 0130): `/api/v3/cloud-environments`, every
 * per-environment call named by the environment's id. The server checks each id against the
 * signed-in user, so an id is never a credential.
 */
import type { CloudEnvironmentItem, CloudEnvironmentList } from "#lib/api/v3/cloudEnvironments.ts";
import { flagCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { apiV3, ApiV3Error, type ApiV3Options } from "#lib/utils/apiV3.ts";
import type { Availability, EnvironmentView } from "#lib/types/CloudEnvironment.ts";

export type { Availability, EnvironmentView };

/** What one read of the list says: the environments, and what the server allows this user. */
export type CloudList = Omit<Availability, "manager">;

const PATH = "/cloud-environments";
const TIMEOUT_MS = 20_000;
/** A create waits for the manager (an image may have to be pulled): give it room. */
const CREATE_TIMEOUT_MS = 10 * 60_000;

/** An error answer: the server's code (`limit_reached`, `sign_in_again`, …) and message. */
export class CloudApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string
	) {
		super(message);
		this.name = "CloudApiError";
	}
}

async function call<T>(path: string, options: ApiV3Options, timeoutMs: number): Promise<T> {
	try {
		return await apiV3<T>(path, { ...options, signal: AbortSignal.timeout(timeoutMs) });
	} catch (err) {
		if (!(err instanceof ApiV3Error)) throw err;
		if (err.code === "reauth_required") flagCodeReauth();
		// One code of the API covers several causes: the panel tells them apart by the reason.
		const reason = err.details?.reason;
		throw new CloudApiError(
			err.code ? err.message : `The request failed with status ${err.status}.`,
			err.status,
			typeof reason === "string" ? reason : (err.code ?? "error")
		);
	}
}

function view({ computerId, machine, ...item }: CloudEnvironmentItem): EnvironmentView {
	return {
		...(item as Omit<EnvironmentView, "deviceId" | "machine">),
		deviceId: computerId,
		machine: (machine ?? null) as EnvironmentView["machine"],
	};
}

/** Whether cloud environments are on for this user, and the environments with their live state. */
export async function loadCloud(): Promise<CloudList> {
	const list = await call<CloudEnvironmentList>(PATH, {}, TIMEOUT_MS);
	// An answer of another shape is passed on as it is: the store checks before it uses one.
	const environments = Array.isArray(list?.environments)
		? list.environments.map(view)
		: (undefined as unknown as EnvironmentView[]);
	return { ...(list as unknown as CloudList), environments };
}

export async function createEnvironment(name?: string): Promise<EnvironmentView> {
	const item = await call<CloudEnvironmentItem>(
		PATH,
		{ method: "POST", body: name === undefined ? {} : { name } },
		CREATE_TIMEOUT_MS
	);
	return view(item);
}

async function act(environmentId: string, path: "/start" | "/stop") {
	const options: ApiV3Options = { method: "POST", body: { environmentId } };
	return view(await call<CloudEnvironmentItem>(`${PATH}${path}`, options, CREATE_TIMEOUT_MS));
}

export const stopEnvironment = (id: string) => act(id, "/stop");
export const startEnvironment = (id: string) => act(id, "/start");

export async function renameEnvironment(environmentId: string, name: string) {
	const options: ApiV3Options = { method: "PATCH", body: { environmentId, name } };
	return view(await call<CloudEnvironmentItem>(PATH, options, TIMEOUT_MS));
}

export async function deleteEnvironment(id: string): Promise<void> {
	await call(`${PATH}?environmentId=${encodeURIComponent(id)}`, { method: "DELETE" }, TIMEOUT_MS);
}
