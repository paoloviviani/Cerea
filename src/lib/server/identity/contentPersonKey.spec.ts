/** ADR 0161 step 1, `customModels`, `skills` and `memories`: rows under either key, off and on. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const custom = await import("#lib/server/customModels.ts");
const memory = await import("#lib/server/memory/service.ts");
const skills = await import("#lib/server/skills/service.ts");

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
	for (const c of ["customModels", "memories", "skills"] as const)
		await dbm.collections[c].deleteMany({});
});

const content = (name: string) => `---\nname: ${name}\ndescription: d\n---\nbody`;

describe("memories", () => {
	it("stays on the ObjectId while off, and reads both keys and writes the person key when on", async () => {
		h.switchOffRekey();
		await memory.rememberFact({ userId: a._id, text: "one", source: "user" });
		expect((await dbm.collections.memories.findOne({}))?.userId).toEqual(a._id);
		await h.enableRekey();
		await memory.rememberFact({ userId: a._id, text: "two", source: "user" });
		expect((await memory.listMemories(a._id)).map((m) => m.text).sort()).toEqual(["one", "two"]);
		expect((await dbm.collections.memories.findOne({ text: "two" }))?.userId).toBe("gw-a");
		expect(await memory.listMemories(b._id)).toEqual([]);
		const old = await dbm.collections.memories.findOne({ text: "one" });
		expect(await memory.deleteMemory(b._id, old?._id ?? new ObjectId())).toBe(false);
	});
});

describe("skills", () => {
	it("finds, updates and refuses a taken name under either key", async () => {
		h.switchOffRekey();
		const first = await skills.createSkill(a._id, content("one"));
		expect(first.userId).toEqual(a._id);
		await h.enableRekey();
		const second = await skills.createSkill(a._id, content("two"));
		expect(second.userId).toBe("gw-a");
		expect((await skills.listUserSkills(a._id)).map((s) => s.name).sort()).toEqual(["one", "two"]);
		await expect(skills.createSkill(a._id, content("one"))).rejects.toThrow();
		expect(await skills.listUserSkills(b._id)).toEqual([]);
		expect(await skills.deleteSkill(b._id, first._id)).toBe(false);
		expect(await skills.deleteSkill(a._id, first._id)).toBe(true);
	});
});

async function seedModel(userId: ObjectId | string, name: string) {
	const _id = new ObjectId();
	await dbm.collections.customModels.insertOne({
		_id,
		userId,
		name,
		nameKey: name,
		baseModelId: "x",
		systemPrompt: "p",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

describe("a skill's body by name", () => {
	it("is found under either key only when on, never for another user", async () => {
		await skills.createSkill(a._id, content("mine"));
		await h.enableRekey();
		await skills.createSkill(a._id, content("keyed"));
		for (const name of ["mine", "keyed"]) {
			expect((await skills.findSkillBody(a._id, name))?.name).toBe(name);
			expect(await skills.findSkillBody(b._id, name)).toBeUndefined();
		}
	});
});

describe("custom models", () => {
	it("is listed and found under either key only when on, never by another user", async () => {
		h.switchOffRekey();
		await seedModel(a._id, "old");
		await seedModel(a.gatewayUserId, "keyed");
		const names = async (user: Person) =>
			(await custom.listCustomModels(custom.ownerFilter(h.localsOf(user)))).map((m) => m.name);
		expect(await names(a)).toEqual(["old"]);
		await h.enableRekey();
		expect(await names(a)).toEqual(["keyed", "old"]);
		expect(await names(b)).toEqual([]);
	});

	it("merges a clashing name by renaming, and erases and counts both keys", async () => {
		await h.enableRekey();
		await seedModel(a._id, "same");
		await seedModel(b.gatewayUserId, "same");
		const entry = h.entryFor("customModels");
		expect(await entry.merge(a._id, b._id)).toBe(1);
		const rows = await dbm.collections.customModels.find({ userId: "gw-b" }).toArray();
		expect(rows.map((r) => r.name).sort()).toEqual(["same", "same (merged)"]);
		expect(await entry.count?.(b._id, h.NO_CONVERSATIONS)).toBe(2);
		expect(await entry.erase(b._id, h.NO_CONVERSATIONS)).toBe(2);
	});
});
