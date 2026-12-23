/**
 * The git panel's writes (§9.3, ADR 0135). The audit row names the op and the outcome, never a
 * path, a message or a diff.
 */
import type { gitBranch, gitCommit, gitStage, gitUnstage } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";
import type { CodeContext } from "./route.ts";

type GitWriteEndpoint = typeof gitStage | typeof gitUnstage | typeof gitCommit | typeof gitBranch;

export const NO_STORE = { headers: { "Cache-Control": "private, no-store" } };

type GitWriteOp = "stage" | "unstage" | "commit" | "branch";

/** Runs one git write and audits it, whether it went through or the computer refused it. */
export async function auditedGitWrite<T>(
	{
		event,
		deviceId,
		workspaceId,
	}: {
		event: Parameters<typeof recordCodeAudit>[0];
		deviceId: string;
		workspaceId: string;
	},
	op: GitWriteOp,
	run: () => Promise<T>
): Promise<T> {
	const audit = (outcome: string) =>
		recordCodeAudit(event, { action: `git.${op}`, deviceId, workspaceId, outcome });
	try {
		const result = await run();
		await audit("ok");
		return result;
	} catch (err) {
		if (err instanceof OpError) await audit(err.code);
		throw err;
	}
}

/** One git write of the panel's, and its answer (a failed commit hook carries its output). */
export async function gitWrite<E extends GitWriteEndpoint>(
	ctx: CodeContext<E>,
	op: GitWriteOp,
	run: () => Promise<unknown>
): Promise<Response> {
	try {
		const result = await auditedGitWrite(
			{ event: ctx.event, deviceId: ctx.deviceId, workspaceId: ctx.params.id },
			op,
			run
		);
		return ctx.json(result as never, NO_STORE);
	} catch (err) {
		if (!(err instanceof OpError)) throw err;
		// A hook that failed or timed out: its output goes to the panel with the message.
		const output = err.details?.output;
		if (op === "commit" && typeof output === "string") {
			return ctx.json(
				{
					code: err.code,
					message: err.message,
					reason: err.details?.reason === "timeout" ? "timeout" : "failed",
					output,
				} as never,
				{ status: 400, headers: { "Cache-Control": "private, no-store" } }
			);
		}
		return callOp(() => Promise.reject(err));
	}
}
