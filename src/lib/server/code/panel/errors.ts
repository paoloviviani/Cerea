/**
 * How the code panel's routes turn what a machine answers into what the browser sees.
 */
import { OpError } from "#lib/types/machineProtocol.ts";
import { readableBackendMessage } from "#lib/server/code/sessionRemoval.ts";
import { refuse, type PanelRefusal, type RefusalCode } from "./refusal.ts";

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

/** What one `OpError` of a machine means: the status the browser sees, and why. `unavailable`
 * covers both an offline machine (the registry rejects instantly, R1) and a per-op deadline
 * expiring. */
export function opRefusal(err: OpError): { status: number; message: string } & PanelRefusal {
	const answer = (
		status: number,
		code: RefusalCode,
		message = err.message,
		details?: Record<string, unknown>
	) => ({ status, message, code, detail: message, ...(details ? { details } : {}) });
	const known = () => {
		switch (err.code) {
			case "not_found":
				return answer(404, "not_found");
			case "invalid":
				return answer(400, "invalid_request");
			case "forbidden":
				return answer(403, "refused_by_computer");
			case "unsupported":
				return answer(404, "not_supported_by_computer");
			case "conflict":
				return answer(409, "conflict");
			case "too_large":
				return answer(413, "file_too_large");
			default:
				return answer(
					502,
					err.code === "unavailable" ? "computer_offline" : "upstream_error",
					readableBackendMessage(err.message)
				);
		}
	};
	const refusal = known();
	// The two refusals a client needs more than a sentence for: a save against an old revision
	// (`files.write`), and a commit hook that failed or timed out (`git.commit`).
	const { revision, output, reason } = err.details ?? {};
	if (typeof output === "string") {
		return {
			...refusal,
			code: "commit_failed",
			details: { output, reason: reason === "timeout" ? "timeout" : "failed" },
		};
	}
	if (err.code === "conflict" && typeof revision === "string") {
		return { ...refusal, code: "file_changed", details: { revision } };
	}
	return refusal;
}

export async function callOp<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (err instanceof OpError) {
			const { status, code, message, details } = opRefusal(err);
			refuse(status, code, message, { details });
		}
		throw err;
	}
}
