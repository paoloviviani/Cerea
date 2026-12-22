import { agentsSubagentTimeline } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { toolImageUrl } from "#lib/server/code/toolImages.ts";

export const GET = codeRoute(agentsSubagentTimeline, async ({ link, deviceId, params }) => {
	const { snapshotToUpdates } = await import("#lib/server/code/machineTimeline.ts");
	const childId = params.subId;
	const sync = await callOp(() => link.sessionSync({ sessionId: childId }));
	const updates =
		"snapshot" in sync
			? snapshotToUpdates(
					sync.snapshot,
					(sha256) => toolImageUrl(deviceId, childId, sha256),
					childId
				)
			: [];
	return { updates };
});

export const fallback = codeFallback;
