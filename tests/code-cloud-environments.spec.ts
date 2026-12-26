/**
 * Cloud environments in the Agents panel (ADR 0130), end to end against the real app and its real
 * cloud API, with the sandbox manager stood in by `tests/mock-sandbox-manager.ts` (a table, no
 * Docker). The path a user takes: Create cloud environment beside Pair, the progress card, the
 * machine appearing as a row once galopin has connected (a `FakeMachine` on the machine link with
 * the access token Cerea would have handed the container), then Stop, Start, Rename, the idle
 * stop, the limit of three (said when pressed), Delete behind its inline confirmation, and the sign-in notice.
 */
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE, openComputers } from "./fixtures";
import { seedUser } from "./machineHarness";
import type { FakeMachine } from "./fake-machine";
import { SUB, connectEnvironment, control, managerState, seedGrant } from "./cloudHarness";

/** In the sidebar: the Computers page beside it shows the same states and menu. */
const sidebar = (page: Page) => page.locator("nav.app-sidebar");

async function openPanel(page: Page) {
	await page.goto(`${E2E_APP_BASE}/code`);
	await openComputers(page);
}

const createButton = (page: Page) => sidebar(page).getByTestId("cloud-create").first();

test.beforeEach(async () => {
	await control("reset");
});

test("create, pair, stop, start, rename, idle stop, limit and delete", async ({
	page,
	db,
	session,
}) => {
	const userId = await seedUser(db, session.sessionId, SUB);
	await seedGrant(db, userId);
	const fakes: FakeMachine[] = [];
	try {
		await openPanel(page);
		// beside Pair, once the server says it is on for this user
		await expect(createButton(page)).toBeVisible();
		await expect(createButton(page)).toHaveAccessibleName("Create cloud environment");
		await expect(createButton(page)).toHaveText("Cloud");
		await expect(createButton(page)).toBeEnabled();

		// creating: the card walks creating -> starting
		await createButton(page).click();
		const card = sidebar(page).getByTestId("cloud-card");
		await expect(card).toBeVisible();
		await expect(card.getByTestId("cloud-progress")).toHaveAttribute(
			"data-step",
			/creating|starting/
		);
		await expect(card.getByTestId("cloud-progress")).toHaveAttribute("data-step", "starting", {
			timeout: 15_000,
		});
		const first = await db.collection("cloudEnvironments").findOne({ userId });
		if (!first) throw new Error("the environment row was not written");
		expect(first.name).toBe("Cloud environment");
		const firstId = first._id.toHexString();
		// the one-time code went to the manager, never to the browser
		const sent = (await managerState()).machines[0] as unknown as { enrolmentCode: string };
		expect(sent.enrolmentCode).toMatch(/^cenrol_/);

		// galopin connects: pairing, then ready once the container that carried the code is replaced
		fakes.push(await connectEnvironment(db, userId, firstId));
		await expect(
			sidebar(page).getByTestId("device-row").filter({ hasText: "Cloud environment" })
		).toBeVisible({
			timeout: 20_000,
		});
		await expect(sidebar(page).getByTestId("cloud-card")).toHaveCount(0);
		await expect(sidebar(page).getByTestId("cloud-progress")).toHaveAttribute(
			"data-step",
			"pairing"
		);
		await control("settle", { owner: userId.toHexString(), id: firstId });
		await expect(sidebar(page).getByTestId("cloud-state")).toHaveText("Running", {
			timeout: 20_000,
		});
		await expect(sidebar(page).getByTestId("cloud-badge")).toBeVisible();
		await expect(sidebar(page).getByTestId("cloud-disk")).toHaveText("Disk 120 MB of 10 GB");
		const row = await db
			.collection("codeDevices")
			.findOne({ userId, cloudEnvironmentId: first._id });
		expect(row?.status).toBe("paired"); // Cerea paired it itself: no Confirm button anywhere
		await expect(page.getByRole("button", { name: "Confirm this computer" })).toHaveCount(0);

		// the menu: Stop / Rename / Delete, and no plain Remove
		await sidebar(page).getByRole("button", { name: "Computer settings" }).click();
		await expect(page.getByRole("menuitem", { name: "Stop" })).toBeVisible();
		await expect(page.getByRole("menuitem", { name: "Remove" })).toHaveCount(0);
		await page.getByRole("menuitem", { name: "Rename" }).click();
		await page.getByLabel("Name of this cloud environment").fill("Research box");
		await page.getByRole("button", { name: "Save" }).click();
		await expect(
			sidebar(page).getByTestId("device-row").filter({ hasText: "Research box" })
		).toBeVisible({
			timeout: 15_000,
		});
		expect((await db.collection("cloudEnvironments").findOne({ _id: first._id }))?.name).toBe(
			"Research box"
		);

		// stop, then start
		await sidebar(page).getByRole("button", { name: "Computer settings" }).click();
		await page.getByRole("menuitem", { name: "Stop" }).click();
		await expect(sidebar(page).getByTestId("cloud-state")).toHaveText("Stopped", {
			timeout: 15_000,
		});
		expect((await managerState()).machines[0].state).toBe("stopped");
		await sidebar(page).getByRole("button", { name: "Computer settings" }).click();
		await page.getByRole("menuitem", { name: "Start" }).click();
		await expect(sidebar(page).getByTestId("cloud-state")).not.toHaveText("Stopped", {
			timeout: 15_000,
		});
		expect((await managerState()).machines[0].state).toBe("running");

		// the idle timer stops it behind Cerea's back: the row says so
		await control("idle", { owner: userId.toHexString(), id: firstId });
		await expect(sidebar(page).getByTestId("cloud-state")).toHaveText(
			"Stopped after 60 minutes idle",
			{
				timeout: 20_000,
			}
		);

		// two more: at the limit, pressing the button says so for a few seconds
		await createButton(page).click();
		await expect(sidebar(page).getByTestId("cloud-card")).toBeVisible();
		await expect(sidebar(page).getByTestId("cloud-card")).toHaveCount(1);
		await expect(createButton(page)).toBeEnabled({ timeout: 20_000 });
		await createButton(page).click();
		await expect(createButton(page)).toHaveText("Cloud", { timeout: 20_000 }); // done creating
		const limit = page.getByText(/You have 3 of 3 cloud environments/);
		await expect(limit).toHaveCount(0);
		await createButton(page).click();
		await expect(limit).toBeVisible();
		await expect(limit).toHaveCount(0, { timeout: 10_000 }); // and it goes away by itself
		expect(await db.collection("cloudEnvironments").countDocuments({ userId })).toBe(3);
		expect((await managerState()).machines).toHaveLength(3);
		const names = (
			await db.collection("cloudEnvironments").find({ userId }).sort({ createdAt: 1 }).toArray()
		).map((e) => e.name);
		expect(names).toEqual(["Research box", "Cloud environment 2", "Cloud environment 3"]);

		// the limit is the server's too: a create that skips the button is refused
		const refused = await page.request.post(`${E2E_APP_BASE}/api/v3/cloud-environments`, {
			data: {},
		});
		expect(refused.status()).toBe(409);
		expect((await refused.json()).code).toBe("limit_reached");

		// creating: Stop and Delete are greyed out with the reason, and the server refuses them too
		const cards = sidebar(page).getByTestId("cloud-card");
		await expect(cards).toHaveCount(2);
		for (const name of ["Stop", "Delete cloud environment"]) {
			const b = cards.first().getByRole("button", { name });
			await expect(b).toBeDisabled();
			await expect(b).toHaveAttribute("title", "Available once it is ready");
		}
		const creating = await db
			.collection("cloudEnvironments")
			.find({ userId, name: { $ne: "Research box" } })
			.toArray();
		for (const c of creating) {
			const environmentId = c._id.toHexString();
			const api = `${E2E_APP_BASE}/api/v3/cloud-environments`;
			for (const res of [
				await page.request.post(`${api}/stop`, { data: { environmentId } }),
				await page.request.delete(`${api}?environmentId=${environmentId}`),
			]) {
				expect(res.status()).toBe(409);
				expect(await res.json()).toMatchObject({
					code: "conflict",
					details: { reason: "environment_busy" },
				});
			}
		}
		expect(await db.collection("cloudEnvironments").countDocuments({ userId })).toBe(3);
		// once ready they work: the containers are swapped and the creation window is over
		for (const c of creating) {
			await control("settle", { owner: userId.toHexString(), id: c._id.toHexString() });
			await db
				.collection("cloudEnvironments")
				.updateOne({ _id: c._id }, { $set: { startedAt: new Date(Date.now() - 11 * 60_000) } });
		}
		await expect(
			cards.first().getByRole("button", { name: "Delete cloud environment" })
		).toBeEnabled({
			timeout: 20_000,
		});

		// delete one card behind its inline confirmation: cancel first, then confirm
		await cards.first().getByRole("button", { name: "Delete cloud environment" }).click();
		await expect(
			page.getByText(
				"Delete this cloud environment and everything in it? Its files cannot be recovered."
			)
		).toBeVisible();
		await page.getByRole("button", { name: "Cancel" }).click();
		expect(await db.collection("cloudEnvironments").countDocuments({ userId })).toBe(3);
		await cards.first().getByRole("button", { name: "Delete cloud environment" }).click();
		await page
			.getByTestId("cloud-delete-confirm")
			.getByRole("button", { name: "Delete", exact: true })
			.click();
		await expect(cards).toHaveCount(1, { timeout: 20_000 });
		expect(await db.collection("cloudEnvironments").countDocuments({ userId })).toBe(2);
		expect((await managerState()).machines).toHaveLength(2);
		// the first environment, with its machine row, is untouched
		await expect(
			sidebar(page).getByTestId("device-row").filter({ hasText: "Research box" })
		).toBeVisible();
	} finally {
		for (const f of fakes) f.close();
	}
});

test("a new environment is one card that says it is being created, never a stopped one", async ({
	page,
	db,
	session,
}) => {
	const userId = await seedUser(db, session.sessionId, SUB);
	await seedGrant(db, userId);
	// longer than the panel's poll (2.5 s), so it reads the environment while the manager makes it
	await control("delay", { ms: 8_000 });
	await openPanel(page);
	await expect(createButton(page)).toBeEnabled({ timeout: 20_000 });
	await createButton(page).click();
	const card = sidebar(page).getByTestId("cloud-card");
	// the server's own row has taken over from the placeholder (which has no buttons)
	await expect(card.getByRole("button", { name: "Stop", exact: true })).toBeVisible({
		timeout: 7_000,
	});
	expect((await managerState()).machines[0].state).toBe("stopped"); // the create is still waiting
	await expect(card).toHaveCount(1);
	await expect(card.getByTestId("cloud-progress")).toHaveAttribute("data-step", "creating");
	await expect(card.getByRole("button", { name: "Delete cloud environment" })).toBeDisabled();
	await expect(sidebar(page).getByTestId("cloud-state")).toHaveCount(0);
	await expect(card.getByTestId("cloud-progress")).toHaveAttribute("data-step", "starting", {
		timeout: 15_000,
	});
	await expect(card).toHaveCount(1);
});

test("deleting a machine row's environment removes the machine and keeps the other environment working", async ({
	page,
	db,
	session,
}) => {
	const userId = await seedUser(db, session.sessionId, SUB);
	await seedGrant(db, userId);
	const fakes: FakeMachine[] = [];
	try {
		await openPanel(page);
		const ids: string[] = [];
		for (let i = 0; i < 2; i++) {
			await expect(createButton(page)).toBeEnabled({ timeout: 20_000 });
			await createButton(page).click();
			await expect
				.poll(async () => await db.collection("cloudEnvironments").countDocuments({ userId }), {
					timeout: 20_000,
				})
				.toBe(i + 1);
			await expect(
				sidebar(page).getByTestId("cloud-card").last().getByTestId("cloud-progress")
			).toHaveAttribute("data-step", "starting", { timeout: 20_000 });
			const env = (
				await db.collection("cloudEnvironments").find({ userId }).sort({ createdAt: 1 }).toArray()
			)[i];
			ids.push(env._id.toHexString());
			fakes.push(await connectEnvironment(db, userId, ids[i]));
			await control("settle", { owner: userId.toHexString(), id: ids[i] });
		}
		await expect(sidebar(page).getByTestId("device-row")).toHaveCount(2, { timeout: 30_000 });
		await expect(sidebar(page).getByTestId("cloud-state")).toHaveText(["Running", "Running"], {
			timeout: 30_000,
		});

		// delete the first one ("Cloud environment", not "Cloud environment 2") from its row's menu
		const rowOfFirst = sidebar(page)
			.getByTestId("device-row")
			.filter({ hasNotText: "Cloud environment 2" });
		await rowOfFirst.getByRole("button", { name: "Computer settings" }).click();
		await page.getByRole("menuitem", { name: "Delete cloud environment" }).click();
		await page
			.getByTestId("cloud-delete-confirm")
			.getByRole("button", { name: "Delete", exact: true })
			.click();
		await expect(sidebar(page).getByTestId("device-row")).toHaveCount(1, { timeout: 20_000 });
		await expect(sidebar(page).getByTestId("device-row")).toContainText("Cloud environment 2");
		const gone = await db
			.collection("codeDevices")
			.findOne({ userId, cloudEnvironmentId: { $exists: true }, status: "revoked" });
		expect(gone).not.toBeNull();
		const left = await db.collection("codeDevices").find({ userId, status: "paired" }).toArray();
		expect(left).toHaveLength(1);
		expect(await db.collection("cloudEnvironments").countDocuments({ userId })).toBe(1);
		expect((await managerState()).machines.map((m) => m.id)).toHaveLength(1);
		// the survivor is still online and still paired: its link was never closed
		await expect(sidebar(page).getByTestId("cloud-state")).toHaveText("Running");
		expect(fakes[1].ws.readyState).toBe(fakes[1].ws.OPEN);
		// and the deleted one's link was closed by Cerea (4403: the environment was deleted)
		await expect.poll(() => fakes[0].ws.readyState, { timeout: 10_000 }).not.toBe(fakes[0].ws.OPEN);
	} finally {
		for (const f of fakes) f.close();
	}
});

test("a user whose background sign-in is gone is told to sign in again, with the action", async ({
	page,
	db,
	session,
}) => {
	await seedUser(db, session.sessionId, SUB); // no grant
	await openPanel(page);
	await expect(createButton(page)).toBeEnabled();
	await expect(page.getByTestId("cloud-sign-in-again")).toHaveCount(0); // only when they try
	await createButton(page).click();
	await expect(page.getByText("Sign in to Cerea again to use cloud environments")).toBeVisible();
	await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
		"href",
		/login\?reauth=1/
	);
	// the server refuses a create too, with its own code (never a raw error in the panel)
	const r = await page.request.post(`${E2E_APP_BASE}/api/v3/cloud-environments`, { data: {} });
	expect(r.status()).toBe(409);
	expect((await r.json()).details.reason).toBe("sign_in_again");
});

test("one user cannot see or act on another user's environment", async ({ page, db, session }) => {
	const userId = await seedUser(db, session.sessionId, SUB);
	await seedGrant(db, userId);
	// someone else's environment, made through the manager and the table
	const other = (
		await db.collection("users").insertOne({
			name: "Other",
			hfUserId: "other-sub",
			createdAt: new Date(),
			updatedAt: new Date(),
		})
	).insertedId;
	const env = await db.collection("cloudEnvironments").insertOne({
		userId: other,
		slot: 1,
		machineId: "cloud-other",
		name: "Not yours",
		status: "running",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const id = env.insertedId.toHexString();
	await openPanel(page);
	await expect(createButton(page)).toBeEnabled();
	await expect(page.getByText("Not yours")).toHaveCount(0);
	const api = `${E2E_APP_BASE}/api/v3/cloud-environments`;
	const data = { environmentId: id };
	expect((await (await page.request.get(api)).json()).environments).toEqual([]);
	expect((await page.request.patch(api, { data: { ...data, name: "mine now" } })).status()).toBe(
		404
	);
	expect((await page.request.post(`${api}/stop`, { data })).status()).toBe(404);
	expect((await page.request.post(`${api}/start`, { data })).status()).toBe(404);
	expect((await page.request.delete(`${api}?environmentId=${id}`)).status()).toBe(404);
	expect((await db.collection("cloudEnvironments").findOne({ _id: env.insertedId }))?.name).toBe(
		"Not yours"
	);
});
