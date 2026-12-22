import { error } from "@sveltejs/kit";
import { agentsPermissionMode } from "#lib/codeContract.ts";
import { autoClassesFor } from "#lib/server/agentReview.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The session's blanket: Deny / Ask / Allow, until changed. The machine decides what that means
// (the untouched set, the ceiling, subagents following their root) and answers `invalid` for a
// subagent's id, which `callOp` surfaces as a 400. The answer says only that the machine took it;
// the client re-reads the session for the truth. Audited by session and mode.
export const POST = codeRoute(agentsPermissionMode, async (ctx) => {
	const body = await ctx.body();
	const sessionId = ctx.params.id;
	const auto = body.mode === "ask" && body.auto === true;
	const audit = {
		action: "permission.mode",
		deviceId: ctx.deviceId,
		sessionId,
		mode: auto ? "auto" : body.mode,
	};
	const owner = ctx.event.locals.user;
	if (auto && !owner) error(401, "Login required");
	const autoClasses = auto && owner ? await autoClassesFor(owner._id) : undefined;
	try {
		await callOp(() =>
			ctx.link.sessionSetPermissionMode({
				sessionId,
				mode: body.mode,
				...(autoClasses ? { autoClasses } : {}),
			})
		);
	} catch (err) {
		await recordCodeAudit(ctx.event, { ...audit, outcome: "refused" });
		throw err;
	}
	await recordCodeAudit(ctx.event, { ...audit, outcome: "sent" });
	return { ok: true };
});

export const fallback = codeFallback;
