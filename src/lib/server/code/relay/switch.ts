import type { ObjectId } from "mongodb";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { deleteTicketsOf } from "./tickets";
import { findSettings } from "#lib/server/settingsStore.ts";

/**
 * The user's switch for relayed coordination (ADR 0121 section 9): `Settings.relayedCoordinationEnabled`,
 * on unless the stored value is `false`. Read on every `coord.*` call, so a toggle takes effect at once,
 * for a card already waiting too (its ticket is checked at call time against the current switch).
 */
export async function relayedCoordinationOn(userId: ObjectId): Promise<boolean> {
	const settings = await findSettings(
		{ userId },
		{ projection: { relayedCoordinationEnabled: 1 } }
	);
	return settings?.relayedCoordinationEnabled !== false;
}

/**
 * The switch just changed. Turning it off deletes the user's open tickets; either way one audit
 * row `coord.switch` says which way, with no computer: the switch is the user's.
 */
export async function onRelaySwitchChanged(userId: ObjectId, on: boolean): Promise<void> {
	if (!on) await deleteTicketsOf(userId);
	await recordCodeAuditRow(userId, {
		action: "coord.switch",
		origin: "user",
		outcome: on ? "on" : "off",
	});
}

/**
 * Runs `write`, which saves the user's settings, and records a change of the switch. `requested`
 * is what the write asks for; undefined when it does not touch the switch.
 */
export async function withRelaySwitch(
	userId: ObjectId | undefined,
	requested: boolean | undefined,
	write: () => Promise<unknown>
): Promise<void> {
	const before =
		userId && requested !== undefined ? await relayedCoordinationOn(userId) : undefined;
	await write();
	if (userId && before !== undefined) {
		const after = requested !== false;
		if (after !== before) await onRelaySwitchChanged(userId, after);
	}
}
