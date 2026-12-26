/**
 * Removing a device's pairing from the sidebar — Remove in the ⋯ menu of a
 * paired row, and the reject button on a pending one — must send a real
 * DELETE to `/api/v3/computers?id=...` and drop the row from the tree.
 * This had never been exercised by any spec: `listDevices` returned every
 * row regardless of `status`, so a revoked device kept rendering exactly
 * like a live one and the action looked like it did nothing. Runs under
 * `E2E_APP_BASE` too (set it to `/chat` in the environment) — live serves
 * Cerea behind that base path.
 */
import { test, expect, E2E_APP_BASE, openComputers, sidebarComputer } from "./fixtures";
import { ObjectId } from "mongodb";
import { seedUser } from "./machineHarness";
import type { Db } from "mongodb";

async function seedDevice(
	db: Db,
	userId: ObjectId,
	overrides: Record<string, unknown> = {}
): Promise<ObjectId> {
	const deviceId = new ObjectId();
	const now = new Date();
	await db.collection("codeDevices").insertOne({
		_id: deviceId,
		userId,
		machineId: `srv_e2e_${deviceId.toHexString()}`,
		name: "real e2e box",
		status: "paired",
		sub: "e2e-sub",
		iss: "https://issuer.example.org",
		backends: [],
		policy: { workspaceRoots: [], allowFreeModels: false },
		credentialState: "ok",
		createdAt: now,
		updatedAt: now,
		pairedAt: now,
		...overrides,
	} as never);
	return deviceId;
}

test("removing a paired device sends a real DELETE and the row goes away", async ({
	page,
	db,
	session,
}) => {
	const userId = await seedUser(db, session.sessionId, "e2e-sub");
	const deviceId = await seedDevice(db, userId);

	const deletes: number[] = [];
	page.on("requestfinished", async (req) => {
		if (req.method() === "DELETE" && req.url().includes("/api/v3/computers")) {
			deletes.push((await req.response())?.status() ?? 0);
		}
	});

	await page.goto(`${E2E_APP_BASE}/code`);
	await openComputers(page);
	// The sidebar's row and its menu: the Computers page beside it shows the same.
	await expect(sidebarComputer(page, "real e2e box")).toBeVisible();

	// The machine's ⋯ menu holds the removal (no trash on the row any more).
	await page.locator("nav.app-sidebar").getByRole("button", { name: "Computer settings" }).click();
	await page.getByRole("menuitem", { name: "Remove computer" }).click();
	// Revoking is confirmed first: the dialog names the machine and says what ends.
	await page.getByRole("dialog").getByRole("button", { name: "Remove computer" }).click();
	await expect(page.getByText("real e2e box")).toHaveCount(0, { timeout: 10_000 });

	// The listener records the status after awaiting the response, a beat after
	// the row goes: wait for it rather than read the list at once.
	await expect.poll(() => deletes, { message: "no DELETE reached the server" }).toEqual([204]);
	const row = await db.collection("codeDevices").findOne({ _id: deviceId });
	expect(row?.status).toBe("revoked");
});

test("rejecting a pending device sends a real DELETE and the row goes away", async ({
	page,
	db,
	session,
}) => {
	const userId = await seedUser(db, session.sessionId, "e2e-sub");
	const deviceId = await seedDevice(db, userId, {
		status: "pending",
		credentialState: undefined,
		pairedAt: undefined,
	});

	const deletes: number[] = [];
	page.on("requestfinished", async (req) => {
		if (req.method() === "DELETE" && req.url().includes("/api/v3/computers")) {
			deletes.push((await req.response())?.status() ?? 0);
		}
	});

	await page.goto(`${E2E_APP_BASE}/code`);
	await openComputers(page);
	await expect(sidebarComputer(page, "real e2e box")).toBeVisible();

	await page.getByTitle("Reject this computer").click();
	await page.getByRole("dialog").getByRole("button", { name: "Reject computer" }).click();
	await expect(page.getByText("real e2e box")).toHaveCount(0, { timeout: 10_000 });

	// The listener records the status after awaiting the response, a beat after
	// the row goes: wait for it rather than read the list at once.
	await expect.poll(() => deletes, { message: "no DELETE reached the server" }).toEqual([204]);
	const row = await db.collection("codeDevices").findOne({ _id: deviceId });
	expect(row?.status).toBe("revoked");
});
