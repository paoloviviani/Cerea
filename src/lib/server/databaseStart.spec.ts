/**
 * A spec file that ends while the database is still connecting must not take the run down: the
 * test set-up waits for the start. Nothing here awaits it, on purpose.
 */
import { expect, it } from "vitest";
import "#lib/server/database.ts";

it("may end while the database is still connecting", () => {
	expect(true).toBe(true);
});
