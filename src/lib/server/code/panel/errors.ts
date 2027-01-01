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

/** `unavailable` is said of three things: a request never sent (no live link), one sent whose
 * answer never came (a deadline, a lost link), and whatever the computer itself could not
 * classify. An app may repeat the first safely, and must not repeat the second blindly. */
function unavailableCode(err: OpError): RefusalCode {
	if (err.details?.linkLost === true) return "computer_did_not_answer";
	if (err.details?.notConnected === true) return "computer_offline";
	return "upstream_error";
}

/** What one `OpError` of a machine means: the status the browser sees, and why. */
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
			case "open_elsewhere":
				return answer(409, "open_elsewhere", err.message, err.details);
			case "too_large":
				return answer(413, "file_too_large");
			default:
				return answer(
					502,
					err.code === "unavailable" ? unavailableCode(err) : "upstream_error",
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
	// Null is what a computer says of a file that is no longer there.
	if (err.code === "conflict" && (typeof revision === "string" || revision === null)) {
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
