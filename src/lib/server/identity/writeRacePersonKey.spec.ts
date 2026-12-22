/** `writeOwnedRow`'s retry, with a real duplicate key from a unique index on the owner (ADR 0161). */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const { writeOwnedRow } = await import("./ownedRow.ts");
const { indexesReady } = await import("./restPersonKey.indexes.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	await h.enableRekey();
});
afterEach(async () => {
	await h.disableRekey();
	await dbm.collections.settings.deleteMany({});
});

describe("two writers creating one user's row at once", () => {
	it("retries the one that loses, onto the row the other made", async () => {
		await indexesReady("settings", "userId_1");
		// Both look before either writes, so both try to insert.
		let waiting = 2;
		let release!: () => void;
		const both = new Promise<void>((resolve) => (release = resolve));
		const errors: unknown[] = [];
		let attempts = 0;
		const write = (value: string) =>
			writeOwnedRow(dbm.collections.settings, a._id, {}, async (filter, set) => {
				attempts++;
				const found = await dbm.collections.settings.findOne(filter);
				if (waiting > 0 && --waiting === 0) release();
				await both;
				try {
					if (!found) {
						await dbm.collections.settings.insertOne({ ...set, [value]: true } as never);
						return;
					}
					await dbm.collections.settings.updateOne(filter, { $set: { ...set, [value]: true } });
				} catch (err) {
					errors.push(err);
					throw err;
				}
			});

		await Promise.all([write("first"), write("second")]);

		expect(errors).toEqual([expect.objectContaining({ code: 11000 })]);
		expect(attempts).toBe(3);
		expect(await dbm.collections.settings.find({}).toArray()).toEqual([
			expect.objectContaining({ userId: "gw-a", first: true, second: true }),
		]);
	});
});
