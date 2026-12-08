/**
 * The admin Skills page marks a built-in skill that was edited here, and
 * restoring the shipped version clears the mark.
 *
 * An edited built-in no longer receives updates on an upgrade, which used to
 * be invisible. The page now says so (a "Changed here" badge with its
 * reason) and offers "Restore the shipped version".
 */
import { mkdirSync } from "node:fs";
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";
import type { Db } from "mongodb";

/** Same signed-in administrator as `knowledge-screen.spec.ts`. */
async function installAdminSession(db: Db, sessionId: string): Promise<void> {
	const now = new Date();
	const { insertedId } = await db.collection("users").insertOne({
		name: "E2E Admin",
		username: "e2e-admin",
		hfUserId: "e2e-admin-sub",
		avatarUrl: undefined,
		createdAt: now,
		updatedAt: now,
	});
	await db.collection("sessions").insertOne({
		sessionId,
		userId: insertedId,
		expiresAt: new Date(now.getTime() + 24 * 3600 * 1000),
		createdAt: now,
		updatedAt: now,
		authTime: now,
		oauth: {
			token: { value: "e2e-admin-token", expiresAt: new Date(now.getTime() + 3600 * 1000) },
		},
	});
	await db.collection("settings").updateOne({ sessionId }, { $set: { userId: insertedId } });
}

const SHOTS = process.env.SKILL_BADGE_SHOTS;

test("an edited built-in skill is marked, and restoring clears the mark", async ({
	page,
	db,
	session,
}) => {
	await installAdminSession(db, session.sessionId);
	await page.goto(`${E2E_APP_BASE}/admin/skills`);

	// Untouched seeds carry the Built-in label and no Changed here badge.
	await expect(page.getByText("csv-shaping", { exact: true })).toBeVisible();
	await expect(page.getByText("Changed here", { exact: true })).toHaveCount(0);
	await expect(page.getByText("Built-in", { exact: true }).first()).toBeVisible();

	// An administrator's edit, written the way the edit action writes it:
	// content changes, the seed hash stays.
	await db.collection("skills").updateOne(
		{ scope: "deployment", name: "csv-shaping" },
		{
			$set: {
				content:
					"---\nname: csv-shaping\ndescription: Our own CSV rules.\n---\n\n# Our CSV rules\n\nEdited here.",
				description: "Our own CSV rules.",
				enabled: false,
			},
		}
	);
	await page.reload();
	await expect(page.getByText("Changed here", { exact: true })).toHaveCount(1);
	await expect(
		page.getByText("Updates aren't installed for this skill because it was changed here.")
	).toBeVisible();
	if (SHOTS) {
		mkdirSync(SHOTS, { recursive: true });
		await page.screenshot({ path: `${SHOTS}/admin-skills-changed-here.png`, fullPage: true });
	}

	// Restore: confirm, then the badge is gone and the shipped text is back.
	page.once("dialog", (dialog) => void dialog.accept());
	await page.getByRole("button", { name: "Restore the shipped version" }).click();
	await expect(page.getByText("Changed here", { exact: true })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Restore the shipped version" })).toHaveCount(0);
	if (SHOTS) {
		await page.screenshot({ path: `${SHOTS}/admin-skills-restored.png`, fullPage: true });
	}

	const row = await db.collection("skills").findOne({ scope: "deployment", name: "csv-shaping" });
	expect(row?.content).not.toContain("Edited here.");
	expect(row?.enabled).toBe(false);
	// …and it is upgradable again after a reload: still no badge.
	await page.reload();
	await expect(page.getByText("Changed here", { exact: true })).toHaveCount(0);
});
