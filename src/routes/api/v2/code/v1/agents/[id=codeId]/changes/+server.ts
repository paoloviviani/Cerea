import { error } from "@sveltejs/kit";
import { agentsChanges } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toFileChanges } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { sessionChangesResultSchema } from "#lib/types/machineProtocol.ts";
import type { CodeChanges } from "#lib/types/CodeAgent.ts";

// What the agent changed in one turn (§6 session.changes). A galopin without the capability answers
// the checkout's uncommitted changes, flagged `legacy`, so the review still lists files and says to
// update.
export const GET = codeRoute(agentsChanges, async (ctx) => {
	const sessionId = ctx.params.id;
	const { messageId } = ctx.query(["messageId"]);
	if (ctx.device.machine?.capabilities.sessionChanges !== true) {
		const { files } = await callOp(() => ctx.link.sessionDiff({ sessionId }));
		return {
			source: "uncommitted" as const,
			scope: "workspace" as const,
			running: false,
			legacy: true,
			files: toFileChanges(files),
		};
	}
	const raw = await callOp(() => ctx.link.sessionChanges({ sessionId, messageId }));
	const parsed = sessionChangesResultSchema.safeParse(raw);
	if (!parsed.success) error(502, "The machine sent a change list this version cannot read.");
	const res = parsed.data;
	const out: CodeChanges = {
		source: res.source,
		scope: res.scope,
		running: res.running === true,
		files: toFileChanges(res.files ?? []),
		...(res.since ? { since: res.since } : {}),
		...(res.truncated ? { truncated: true } : {}),
	};
	return out;
});

export const fallback = codeFallback;
