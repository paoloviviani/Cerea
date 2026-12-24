/**
 * Two windows of one user: a chat renamed or deleted in one follows in the other through the
 * event stream, with no reload, and an open chat that was deleted keeps its page.
 */
import { ObjectId, type Db } from "mongodb";
import { expect, seedConversation, test, E2E_APP_BASE } from "./fixtures";

/** The stream is for signed-in users: the session becomes one. */
async function signIn(db: Db, sessionId: string): Promise<ObjectId> {
	const now = new Date();
	const { insertedId } = await db.collection("users").insertOne({
		name: "E2E Owner",
		username: "e2e-owner",
		hfUserId: "e2e-owner-sub",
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
			token: { value: "e2e-owner-token", expiresAt: new Date(now.getTime() + 3600 * 1000) },
		},
	});
	await db.collection("settings").updateOne({ sessionId }, { $set: { userId: insertedId } });
	return insertedId;
}

test("a rename and a delete in one window show in the other", async ({
	context,
	page,
	db,
	session,
}) => {
	const userId = await signIn(db, session.sessionId);
	const id = await seedConversation(db, session.sessionId, {
		title: "Shared between windows",
		raw: { userId, sessionId: undefined },
	});
	// The test server speaks HTTP/1.1, over which the page opens no stream.
	await context.addInitScript(() => {
		Object.defineProperty(PerformanceResourceTiming.prototype, "nextHopProtocol", {
			get: () => "h2",
		});
	});

	const other = await context.newPage();
	const streaming = other.waitForResponse((res) => res.url().endsWith("/api/v3/events"));
	await other.goto(`${E2E_APP_BASE}/conversation/${id}`);
	await streaming;
	await page.goto(`${E2E_APP_BASE}/`);

	const here = page.locator("nav.app-sidebar");
	const there = other.locator("nav.app-sidebar");
	await expect(there.getByText("Shared between windows")).toBeVisible();

	await here.getByRole("link", { name: "Shared between windows" }).dblclick();
	await here.getByRole("textbox").fill("Renamed elsewhere");
	await here.getByRole("textbox").press("Enter");
	await expect(there.getByText("Renamed elsewhere")).toBeVisible({ timeout: 10_000 });

	await page.request.delete(`${E2E_APP_BASE}/api/v3/conversations/${id}`, {
		headers: { origin: new URL(page.url()).origin },
	});
	await expect(there.getByText("Renamed elsewhere")).toHaveCount(0, { timeout: 10_000 });
	expect(other.url()).toContain(`/conversation/${id}`);
	await expect(other.getByText("seeded answer")).toBeVisible();
});
