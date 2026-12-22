import { profilesGet, profilesSet } from "#lib/codeContract.ts";
import { error } from "@sveltejs/kit";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { delegateProfilesBody, parseDelegateProfiles } from "#lib/types/machineProtocol.ts";

// The machine's delegate profiles (§6 "Delegate profiles"): a name and a model each. Per device, and
// the device must be the caller's own paired one (`getPairedDevice`, like every route here): its
// owner is the only person who can read or replace them. A galopin without the capability answers
// `unsupported` (404, with its own sentence), an offline machine 502, like every other read here.
export const GET = codeRoute(profilesGet, async ({ link }) =>
	parseDelegateProfiles(await callOp(() => link.profilesList()))
);

// Replace the machine's delegate profiles, whole. The machine validates everything that matters
// (names, count, that each model is one it offers, the default); this only shapes the body. Audited
// by device, the default's name and the outcome, never the model ids.
export const POST = codeRoute(profilesSet, async (ctx) => {
	const body = await ctx.body();
	const names = body.profiles.map((p) => p.name);
	if (new Set(names).size !== names.length) error(400, "Each profile name may appear once.");
	const set = { default: body.default ?? null, profiles: body.profiles };
	const audit = {
		action: "profiles.set",
		deviceId: ctx.deviceId,
		...(set.default ? { name: set.default } : {}),
	};
	try {
		const stored = await callOp(() => ctx.link.profilesSet(delegateProfilesBody(set)));
		await recordCodeAudit(ctx.event, { ...audit, outcome: "sent" });
		return parseDelegateProfiles(stored);
	} catch (err) {
		await recordCodeAudit(ctx.event, { ...audit, outcome: "refused" });
		throw err;
	}
});

export const fallback = codeFallback;
