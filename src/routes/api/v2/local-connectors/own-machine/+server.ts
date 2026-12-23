/**
 * The desktop app asks Cerea to expect its own galopin (ADR 0138; appPairing.ts).
 *
 * Called by the app from its signed-in window, after galopin enrolled and before it connects.
 * A connectors machine now pairs itself at its first hello (machines.ts `onHello`), so this record
 * no longer decides whether it is paired; the hello only uses it up. What stays is the answer the
 * app waits for, and the promotion of a row that was waiting from before that change. The user is
 * the session's, the machine id is the one the app read from its own galopin directory, and the
 * record is single use and expires.
 *
 * A server that has local connectors off answers 404. A sign-in older than 7 days answers 401
 * `reauth_required` only where this call would promote a row that was waiting (that is an approval,
 * so it asks the same freshness as the Approve click). Labelling the computer `app` (minting the
 * record, or upgrading a row that paired itself at hello) turns its shared folders and browser on by
 * default, so it needs the same fresh sign-in; with an older one the call still answers 200 but
 * records nothing, and the computer stays `hello` (those two off until the user turns them on).
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { collections } from "#lib/server/database.ts";
import { ringComputers } from "#lib/server/bus/channels.ts";
import { requireLocalConnectors } from "#lib/server/localConnectors.ts";
import { notifyDevicePaired } from "#lib/server/code/machines.ts";
import { sessionAuthFresh } from "#lib/server/code/stepUp.ts";
import { mintAppPairing, validMachineId } from "#lib/server/code/appPairing.ts";
import { machineMode } from "#lib/types/machineProtocol.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

export const POST: RequestHandler = async ({ locals, request }) => {
	const { userId } = requireLocalConnectors(locals);
	const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (type !== "application/json") error(400, "Expected Content-Type: application/json.");
	const body = (await request.json().catch(() => null)) as { machineId?: unknown } | null;
	if (!body || !validMachineId(body.machineId)) error(400, "Expected { machineId }.");
	const machineId = body.machineId;

	const fresh = async () => !!locals.sessionId && (await sessionAuthFresh(locals.sessionId));

	// A row under either key (ADR 0161): the one under the person key wins, a removed one counts.
	const rows = await collections.codeDevices
		.find({ userId: await ownerFilterValue(userId), machineId })
		.toArray();
	const existing = rows.find((row) => typeof row.userId === "string") ?? rows[0];
	if (rows.some((row) => row.status === "revoked")) {
		error(409, "This computer was removed. Remove it from the server's list to pair it again.");
	}
	if (existing) {
		// It connected first. A row still waiting from before connectors machines paired themselves
		// is approved here, as the Approve click would: that needs the same fresh sign-in.
		if (existing.status === "pending" && machineMode(existing.machine) === "connectors") {
			if (!(await fresh())) {
				return json(
					{ code: "reauth_required", message: "Your sign-in is older than 7 days. Sign in again." },
					{ status: 401, headers: { "Cache-Control": "no-store" } }
				);
			}
			const now = new Date();
			const promoted = await collections.codeDevices.updateOne(
				{ _id: existing._id, status: "pending", "machine.mode": "connectors" },
				{ $set: { status: "paired", pairedAt: now, pairedVia: "approve", updatedAt: now } }
			);
			if (promoted.modifiedCount === 1) {
				notifyDevicePaired(existing._id.toString(), "connectors");
				ringComputers(userId);
			}
		} else if (
			existing.status === "paired" &&
			existing.pairedVia === "hello" &&
			machineMode(existing.machine) === "connectors" &&
			(await fresh())
		) {
			// It paired itself at its first hello before the app's ask arrived. The app, signed in
			// as this user and naming this computer's own machine id, vouches for it exactly as a
			// record minted in time would have: its shared folders and browser start on. Like the
			// mint, only on a fresh sign-in; otherwise it stays `hello`, with those two off. A user's
			// explicit off for them while the row was `hello` is not kept across this upgrade (switches
			// are stored relative to the default); the upgrade lands seconds after the first hello.
			await collections.codeDevices.updateOne(
				{ _id: existing._id, status: "paired", pairedVia: "hello", "machine.mode": "connectors" },
				{ $set: { pairedVia: "app", updatedAt: new Date() } }
			);
		}
		return json({ paired: true }, { headers: { "Cache-Control": "no-store" } });
	}
	// The record labels the computer `app` at its hello (its shared folders and browser start on),
	// so it needs a fresh sign-in. Without one the app still gets its answer and starts galopin; the
	// computer pairs itself as `hello`.
	if (!(await fresh())) {
		return json({ paired: false }, { headers: { "Cache-Control": "no-store" } });
	}
	const expiresAt = await mintAppPairing(userId, machineId);
	return json({ paired: false, expiresAt }, { headers: { "Cache-Control": "no-store" } });
};
