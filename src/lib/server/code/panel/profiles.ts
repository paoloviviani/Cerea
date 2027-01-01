/**
 * The computer's delegate profiles (PROTOCOL.md §6 "Delegate profiles"): a name and a model each,
 * shared by the code panel's route and `/api/v3/agents/profiles`.
 */
import { ownModelsAllowed } from "#lib/server/code/ownModels.ts";
import type { RequestEvent } from "@sveltejs/kit";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import {
	delegateProfilesBody,
	parseDelegateProfiles,
	type DelegateProfiles,
} from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { modelDrivable, modelRefusalMessage } from "#lib/server/code/agentSessions.ts";
import { callOp } from "./errors.ts";
import { refuse } from "./refusal.ts";
import { backendForEngine, engineOf } from "#lib/utils/computerAgents.ts";

export async function listProfiles(link: MachineLink): Promise<DelegateProfiles> {
	return parseDelegateProfiles(await callOp(() => link.profilesList()));
}

/**
 * A profile always names its agent. One sent without keeps the stored one while its model is
 * unchanged (a client that does not know agents moves nothing), else takes the computer's default.
 */
async function withAgents(
	link: MachineLink,
	device: Pick<CodeDevice, "backends">,
	set: DelegateProfiles
): Promise<DelegateProfiles> {
	if (set.profiles.every((p) => p.engine)) return set;
	const stored = (await listProfiles(link)).profiles;
	const preferred = device.backends?.[0];
	const byDefault = preferred && engineOf(preferred);
	return {
		...set,
		profiles: set.profiles.map((p) => {
			const engine =
				p.engine ??
				stored.find((old) => old.name === p.name && old.model === p.model)?.engine ??
				byDefault;
			return engine ? { ...p, engine } : p;
		}),
	};
}

/**
 * Replace them, whole. The machine validates everything that matters (names, count, that each
 * model is one it offers, the default); this only shapes the body. Audited by device, the
 * default's name and the outcome, never the model ids.
 */
export async function saveProfiles(
	{
		event,
		link,
		deviceId,
		device,
	}: {
		event: RequestEvent;
		link: MachineLink;
		deviceId: string;
		device: Pick<CodeDevice, "machine" | "backends" | "policy" | "name">;
	},
	set: DelegateProfiles
): Promise<DelegateProfiles> {
	const names = set.profiles.map((p) => p.name);
	if (new Set(names).size !== names.length) {
		refuse(400, "invalid_request", "Each profile name may appear once.");
	}
	const audit = {
		action: "profiles.set",
		deviceId,
		...(set.default ? { name: set.default } : {}),
		appSignInId: event.locals.appSignIn?.id,
	};
	// Only an older galopin on its own providers, with the administrator's switch off, can take a
	// profile on a model Cerea must not offer.
	if (device.policy?.allowFreeModels === true && !(await ownModelsAllowed())) {
		for (const profile of set.profiles) {
			const backend = backendForEngine(device, profile.engine)?.id;
			const check = await modelDrivable(link, device, profile.model, undefined, backend);
			if (!check.ok) {
				refuse(403, "refused_by_computer", modelRefusalMessage(check.reason, device.name));
			}
		}
	}
	try {
		// An older galopin refuses a field it does not know.
		const sent = device.machine?.capabilities?.agents
			? await withAgents(link, device, set)
			: { ...set, profiles: set.profiles.map(({ name, model }) => ({ name, model })) };
		const stored = await callOp(() => link.profilesSet(delegateProfilesBody(sent)));
		await recordCodeAudit(event, { ...audit, outcome: "sent" });
		return parseDelegateProfiles(stored);
	} catch (err) {
		await recordCodeAudit(event, { ...audit, outcome: "refused" });
		throw err;
	}
}
