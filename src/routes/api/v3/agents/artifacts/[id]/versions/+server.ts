import { createAgentArtifactVersionEndpoint } from "#lib/api/v3/artifacts.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { agentArtifactOut } from "#lib/server/api/v3/artifacts.ts";
import { objectIdFrom } from "#lib/server/api/v3/owned.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import {
	ownedAgentCopy,
	writeAgentEdit,
	type WriteGate,
} from "#lib/server/code/panel/artifacts.ts";
import { getPairedDevice } from "#lib/server/codeDevices.ts";
import type { EditRefusal } from "#lib/server/transfer/agentArtifacts.ts";

const GATES: Record<WriteGate, () => ApiProblem> = {
	// The web page words this as saving being off, not as a version that is gone.
	off_here: () =>
		new ApiProblem("not_found", "Saving files is not turned on here.", {
			details: { reason: "saving_off" },
		}),
	computer_refuses: () =>
		new ApiProblem("refused_by_computer", "Saving files is off on this computer."),
	computer_cannot: () =>
		new ApiProblem("not_supported_by_computer", "This computer's galopin cannot save files."),
};

const REFUSALS: Record<
	Exclude<EditRefusal, "conflict" | "not_recorded">,
	[ConstructorParameters<typeof ApiProblem>[0], string]
> = {
	not_found: ["not_found", "No such version of this file."],
	unsupported: ["unsupported_file_type", "This file cannot be edited and written back."],
	secret: ["forbidden", "A file that holds secrets is never written."],
	too_large: ["file_too_large", "The file is too large to save."],
	cap: ["limit_reached", "This session holds as many copies as it may."],
	disabled: ["refused_by_computer", "Saving files is off on this computer."],
	offline: ["computer_offline", "The computer is offline. Nothing was saved."],
	failed: ["upstream_error", "The computer could not save the file."],
};

export const POST = apiRoute(
	createAgentArtifactVersionEndpoint,
	async ({ event, locals, params, body }) => {
		const id = objectIdFrom(params.id);
		const file = locals.user && id ? await ownedAgentCopy(locals.user._id, id) : null;
		if (!locals.user || !file) throw new ApiProblem("not_found", "No such artifact.");
		const device = await getPairedDevice(locals, file.scope.deviceId);
		const outcome = await writeAgentEdit(event, locals.user._id, device, file, {
			baseId: body.baseVersionId,
			content: body.content,
			session: body.editSession,
		});
		if (outcome.saved) {
			return { saved: true, artifact: agentArtifactOut(outcome.file, isWebSession(locals)) };
		}
		if ("gate" in outcome) throw GATES[outcome.gate]();
		const { reason } = outcome;
		if (reason === "unchanged") return { saved: false };
		const revision = "revision" in outcome ? outcome.revision : undefined;
		if (reason === "not_recorded") return { saved: true, revision: revision ?? undefined };
		if (reason === "conflict") {
			throw new ApiProblem(
				"file_changed",
				"The file changed since this version. Nothing was overwritten.",
				revision !== undefined ? { details: { revision } } : {}
			);
		}
		const [code, detail] = REFUSALS[reason];
		throw new ApiProblem(code, detail);
	},
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
