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

/** Runs one git write, audits it, and answers it (a failed commit hook carries its output). */
export async function gitWrite<E extends GitWriteEndpoint>(
	ctx: CodeContext<E>,
	op: "stage" | "unstage" | "commit" | "branch",
	run: () => Promise<unknown>
): Promise<Response> {
	const audit = (outcome: string) =>
		recordCodeAudit(ctx.event, {
			action: `git.${op}`,
			deviceId: ctx.deviceId,
			workspaceId: ctx.params.id,
			outcome,
		});
	try {
		const result = await run();
		await audit("ok");
		return ctx.json(result as never, NO_STORE);
	} catch (err) {
		if (!(err instanceof OpError)) throw err;
		await audit(err.code);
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
