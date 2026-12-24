import { profilesGet, profilesSet } from "#lib/codeContract.ts";
import { listProfiles, saveProfiles } from "#lib/server/code/panel/profiles.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Per device, and the device must be the caller's own paired one (`getPairedDevice`, like every
// route here): its owner is the only person who can read or replace them. A galopin without the
// capability answers `unsupported` (404, with its own sentence), an offline machine 502.
export const GET = codeRoute(profilesGet, ({ link }) => listProfiles(link));

export const POST = codeRoute(profilesSet, async (ctx) => {
	const body = await ctx.body();
	return saveProfiles(ctx, { default: body.default ?? null, profiles: body.profiles });
});

export const fallback = codeFallback;
