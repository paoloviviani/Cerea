/** The identity a parked turn is resumed with (`parkedSweeper`), under ADR 0161. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const { rebuildIdentity } = await import("#lib/server/generation/parkedSweeper.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
});
afterEach(async () => {
	await h.disableRekey();
	await dbm.collections.sessions.deleteMany({});
	await dbm.collections.settings.deleteMany({});
});

const session = (userId: ObjectId | string, value: string) =>
	dbm.collections.sessions.insertOne({
		_id: new ObjectId(),
		sessionId: `s-${value}`,
		userId,
		oauth: { token: { value, expiresAt: new Date(Date.now() + 60_000) } },
		createdAt: new Date(),
		updatedAt: new Date(),
		expiresAt: new Date(Date.now() + 60_000),
	} as never);
const settings = (userId: ObjectId | string, billingOrganization: string) =>
	dbm.collections.settings.insertOne({ userId, billingOrganization } as never);

describe.each(["running", "done"])("a parked turn with the re-key on (%s)", (state) => {
	it.each([
		["account id", "gatewayUserId"],
		["person key", "_id"],
	] as const)(
		"parked under the %s acts as the account, with the session and settings under the other key",
		async (_name, other) => {
			await h.enableRekey();
			if (state === "done") await h.finishRekey();
			const parkKey = other === "_id" ? a.gatewayUserId : a._id;
			await session(a[other], "mine");
			await session(b[other], "theirs");
			await settings(a[other], "org-a");

			const identity = await rebuildIdentity({ userId: parkKey } as never);

			expect(identity.accountId).toEqual(a._id);
			expect(identity.locals.user?._id).toEqual(a._id);
			// Once the run is done, a lookup by person key no longer asks for the account id.
			const leftoverHidden = state === "done" && parkKey === a.gatewayUserId;
			expect(identity.locals.token).toBe(leftoverHidden ? undefined : "mine");
			expect(identity.locals.billingOrganization).toBe(leftoverHidden ? undefined : "org-a");
		}
	);
});
