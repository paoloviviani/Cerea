import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const { state } = vi.hoisted(() => ({ state: { admin: true } }));

vi.mock("$lib/server/admin", () => ({
	requireAdmin: vi.fn(async () => {
		if (!state.admin) throw Object.assign(new Error("forbidden"), { status: 403 });
		return { email: "admin@example.org", isAdmin: true };
	}),
}));

import { collections, ready } from "$lib/server/database";
import { listBuiltinSkills } from "$lib/server/skills/builtinSkills";
import { resetSeedEnsured } from "$lib/server/skills/service";
import { POST } from "./+server";

beforeAll(async () => {
	await ready;
}, 30000);

const found = listBuiltinSkills().find((skill) => skill.name === "csv-shaping");
if (!found) throw new Error("csv-shaping is not a built-in");
const shipped = found;
const user = { _id: new ObjectId() };
let rowId: ObjectId;

const post = (id: string, signedIn = true) =>
	({
		locals: signedIn ? { user, token: "t" } : { token: "t" },
		params: { id },
	}) as unknown as Parameters<typeof POST>[0];
const status = async (run: () => Promise<Response>) =>
	run().then(
		(r) => r.status,
		(e: { status?: number }) => e.status
	);

beforeEach(async () => {
	state.admin = true;
	resetSeedEnsured();
	await collections.skills.deleteMany({ scope: "deployment" });
	rowId = new ObjectId();
	await collections.skills.insertOne({
		_id: rowId,
		userId: new ObjectId(),
		scope: "deployment",
		name: "csv-shaping",
		description: "edited",
		content: "---\nname: csv-shaping\ndescription: edited\n---\n\nEdited.",
		enabled: false,
		createdAt: new Date(),
		updatedAt: new Date(),
		seedHash: shipped.hash,
	});
});

afterEach(async () => {
	await collections.skills.deleteMany({ scope: "deployment" });
	resetSeedEnsured();
});

describe("POST /api/v2/skills/:id/restore", () => {
	it("refuses a non-administrator and changes nothing", async () => {
		state.admin = false;
		expect(await status(async () => POST(post(rowId.toString())))).toBe(403);
		const kept = await collections.skills.findOne({ _id: rowId });
		expect(kept?.description).toBe("edited");
	});

	it("needs a signed-in user and a deployment skill", async () => {
		expect(await status(async () => POST(post(rowId.toString(), false)))).toBe(401);
		expect(await status(async () => POST(post(new ObjectId().toString())))).toBe(404);
		expect(await status(async () => POST(post("nope")))).toBe(404);
	});

	it("restores the shipped version for an administrator, clears the badge and keeps the toggle", async () => {
		const response = await POST(post(rowId.toString()));
		const body = (await response.json()) as {
			data: { enabled: boolean; builtin?: { changed: boolean; newerAvailable: boolean } };
		};
		expect(body.data.builtin).toEqual({ changed: false, newerAvailable: false });
		expect(body.data.enabled).toBe(false);
		const row = await collections.skills.findOne({ _id: rowId });
		expect(row?.content).toBe(shipped.content);
		expect(row?.seedHash).toBe(shipped.hash);
	});

	it("refuses a deployment skill that did not ship", async () => {
		await collections.skills.updateOne({ _id: rowId }, { $set: { name: "my-own" } });
		expect(await status(async () => POST(post(rowId.toString())))).toBe(400);
	});
});
