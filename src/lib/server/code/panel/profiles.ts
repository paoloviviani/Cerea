/**
 * The computer's delegate profiles (PROTOCOL.md §6 "Delegate profiles"): a name and a model each,
 * shared by the code panel's route and `/api/v3/agents/profiles`.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import {
	delegateProfilesBody,
	parseDelegateProfiles,
	type DelegateProfiles,
} from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";
import { refuse } from "./refusal.ts";

export async function listProfiles(link: MachineLink): Promise<DelegateProfiles> {
	return parseDelegateProfiles(await callOp(() => link.profilesList()));
}

/**
 * Replace them, whole. The machine validates everything that matters (names, count, that each
 * model is one it offers, the default); this only shapes the body. Audited by device, the
 * default's name and the outcome, never the model ids.
 */
export async function saveProfiles(
	{ event, link, deviceId }: { event: RequestEvent; link: MachineLink; deviceId: string },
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
	try {
		const stored = await callOp(() => link.profilesSet(delegateProfilesBody(set)));
		await recordCodeAudit(event, { ...audit, outcome: "sent" });
		return parseDelegateProfiles(stored);
	} catch (err) {
		await recordCodeAudit(event, { ...audit, outcome: "refused" });
		throw err;
	}
}
