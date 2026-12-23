/**
 * How the code panel's routes turn what a machine answers into what the browser sees.
 */
import { error } from "@sveltejs/kit";
import { OpError } from "#lib/types/machineProtocol.ts";
import { readableBackendMessage } from "#lib/server/code/sessionRemoval.ts";

/** A provider list asked for the composer's folder. A machine that does not
 * know that workspace (not registered yet, removed, or another machine's)
 * answers not_found; the list is then asked once more without it, so the
 * models still come. Any other error, and a call with no workspace, pass through. */
export async function withWorkspaceFallback<T>(
	workspaceId: string | undefined,
	call: (workspaceArgs: { workspaceId?: string }) => Promise<T>
): Promise<T> {
	return callOp(async () => {
		if (!workspaceId) return call({});
		try {
			return await call({ workspaceId });
		} catch (err) {
			if (err instanceof OpError && err.code === "not_found") return call({});
			throw err;
		}
	});
}

/** Every `OpError` the machine can answer with, mapped to the HTTP status
 * the browser sees. `unavailable` covers both an offline machine (the
 * registry rejects instantly, R1) and a per-op deadline expiring. */
export async function callOp<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (err instanceof OpError) {
			switch (err.code) {
				case "not_found":
					error(404, err.message);
					break;
				case "invalid":
					error(400, err.message);
					break;
				case "forbidden":
					error(403, err.message);
					break;
				case "unsupported":
					error(404, err.message);
					break;
				case "conflict":
					error(409, err.message);
					break;
				case "too_large":
					error(413, err.message);
					break;
				default:
					error(502, readableBackendMessage(err.message));
			}
		}
		throw err;
	}
}
