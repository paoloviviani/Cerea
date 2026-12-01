/**
 * The browser's side of the cloud environments API (ADR 0130): plain JSON under
 * `/api/v2/code/cloud`, every per-environment call named by the environment's id. The server
 * checks each id against the signed-in user, so an id is never a credential.
 */
import { base } from "$app/paths";
import type { Availability, EnvironmentView } from "$lib/types/CloudEnvironment";

export type { Availability, EnvironmentView };

const root = () => `${base}/api/v2/code/cloud`;
const TIMEOUT_MS = 20_000;
/** A create waits for the manager (an image may have to be pulled): give it room. */
const CREATE_TIMEOUT_MS = 10 * 60_000;

/** An error answer: the server's code (`limit`, `sign_in_again`, `capacity`, …) and message. */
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

async function unwrap<T>(response: Response): Promise<T> {
	const text = await response.text();
	let data: unknown = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		/* not JSON */
	}
	if (!response.ok) {
		const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
		throw new CloudApiError(
			error?.message ?? `The request failed with status ${response.status}.`,
			response.status,
			error?.code ?? "error"
		);
	}
	return data as T;
}

const json = { "content-type": "application/json" };

/** Whether cloud environments are on for this user, how many they have of how many, and the environments. */
export async function loadAvailability(): Promise<Availability> {
	return unwrap(await fetch(`${root()}/availability`, { signal: AbortSignal.timeout(TIMEOUT_MS) }));
}

/** The user's environments with the manager's live view (disk, who stopped it), in one call. */
export async function listEnvironments(): Promise<{
	environments: EnvironmentView[];
	limit: number;
	used: number;
}> {
	return unwrap(await fetch(root(), { signal: AbortSignal.timeout(TIMEOUT_MS) }));
}

export async function createEnvironment(name?: string): Promise<EnvironmentView> {
	const body = await unwrap<{ environment: EnvironmentView }>(
		await fetch(root(), {
			method: "POST",
			headers: json,
			body: JSON.stringify(name === undefined ? {} : { name }),
			signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
		})
	);
	return body.environment;
}

async function act(id: string, path: string, init: RequestInit): Promise<EnvironmentView | null> {
	const body = await unwrap<{ environment?: EnvironmentView } | null>(
		await fetch(`${root()}/${encodeURIComponent(id)}${path}`, {
			...init,
			signal: AbortSignal.timeout(init.method === "POST" ? CREATE_TIMEOUT_MS : TIMEOUT_MS),
		})
	);
	return body?.environment ?? null;
}

export const stopEnvironment = (id: string) => act(id, "/stop", { method: "POST" });
export const startEnvironment = (id: string) => act(id, "/start", { method: "POST" });
export const renameEnvironment = (id: string, name: string) =>
	act(id, "", { method: "PATCH", headers: json, body: JSON.stringify({ name }) });
export const deleteEnvironment = (id: string) => act(id, "", { method: "DELETE" });
