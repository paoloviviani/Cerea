/**
 * The default model in a user's settings, as it can be used now: what `/api/v2/user/settings`
 * and `/api/v3` both answer.
 */
import { findCustomModel, ownerFilter } from "#lib/server/customModels.ts";
import { isUnlistedForUsers } from "#lib/server/hiddenModels.ts";
import { authCondition } from "#lib/server/auth.ts";
import { updateSettings } from "#lib/server/settingsStore.ts";
import { defaultModel, models, validateModel } from "#lib/server/models.ts";
import { callerByokModels } from "#lib/server/visibleModels.ts";
import { isCustomModelId } from "#lib/utils/customModelId.ts";

/**
 * `stored`, unless it can no longer be used: then the deployment's default model. With an empty
 * catalogue there is no id to fall back to, so the stored value is left alone.
 *
 * A custom model is a valid default when it is this user's own; one that has gone (deleted
 * behind the app's back) resets like any retired model, and so does an unlisted one.
 */
export async function usableDefaultModel(
	locals: App.Locals,
	stored: string | undefined
): Promise<string | undefined> {
	const custom = isCustomModelId(stored);
	// A user's own-key model (`my/<name>`) is valid while it is in their gateway list. If the
	// gateway cannot be asked, leave the stored choice alone rather than reset it over an outage.
	const own = Boolean(stored?.startsWith("my/"));
	const ownList = own ? await callerByokModels(locals) : [];
	const valid = custom
		? Boolean(await findCustomModel(ownerFilter(locals), stored))
		: own
			? ownList === null || ownList.some((m) => m.id === stored)
			: validateModel(models).safeParse(stored).success;
	const current = defaultModel && !valid ? defaultModel.id : stored;

	const entry = models.find((m) => m.id === current);
	return defaultModel && current && entry && isUnlistedForUsers(entry, defaultModel.id)
		? defaultModel.id
		: current;
}

/**
 * Store the usable default in place of the one that was read, and only in place of that one: a
 * choice made since the read stands.
 */
export async function repairDefaultModel(
	locals: App.Locals,
	read: string | undefined,
	usable: string
): Promise<void> {
	await updateSettings(authCondition(locals), { $set: { activeModel: usable } }, undefined, {
		activeModel: read === undefined ? { $exists: false } : read,
	});
}
