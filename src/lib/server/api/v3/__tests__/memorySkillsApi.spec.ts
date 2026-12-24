/** `/api/v3/memories` and `/api/v3/skills` through the real hook and a real MongoDB. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
import { strToU8, zipSync } from "fflate";

const state = vi.hoisted(() => ({ memory: true }));

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/memoryEnabled.ts", () => ({ memoryEnabled: () => state.memory }));

vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async () => ({
		value: "gateway-token",
		expiresAt: new Date(Date.now() + 3_600_000),
	}),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { testCaller } = await import("./appCaller.ts");
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { resetSeedEnsured } = await import("#lib/server/skills/service.ts");

const routes = "../../../../../routes/api/v3";
const memories = await import(`${routes}/memories/+server.ts`);
const memory = await import(`${routes}/memories/[id]/+server.ts`);
const skills = await import(`${routes}/skills/+server.ts`);
const importing = await import(`${routes}/skills/import/+server.ts`);
const skill = await import(`${routes}/skills/[id]/+server.ts`);
const files = await import(`${routes}/skills/[id]/files/+server.ts`);

type Caller = Awaited<ReturnType<typeof testCaller>>;
let owner: Caller;
let other: Caller;

beforeEach(async () => {
	state.memory = true;
	resetSeedEnsured();
	owner = await testCaller();
	other = await testCaller();
});
afterEach(async () => {
	await collections.memories.deleteMany({});
	await collections.skills.deleteMany({});
	await cleanupTestData();
});

async function ask(
	who: Caller["app"],
	handler: RequestHandler,
	path: string,
	options: { method?: string; params?: Record<string, string>; body?: unknown } = {}
) {
	const res = await who(handler, path, options);
	const text = await res.text();
	return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

const add = (text: string, who = owner.app) =>
	ask(who, memories.POST, "/api/v3/memories", { method: "POST", body: { text } });
const one = (id: string) => `/api/v3/memories/${id}`;

describe("memories", () => {
	it("adds, lists in pages, changes and removes", async () => {
		const first = await add("Prefers metric units.");
		expect(first.status).toBe(201);
		expect(first.body).toMatchObject({ source: "user", inPrompt: true });
		await add("Writes in Italian.");
		const page = await ask(owner.web, memories.GET, "/api/v3/memories?limit=1");
		expect(page.body.items[0].text).toBe("Prefers metric units.");
		const next = await ask(
			owner.app,
			memories.GET,
			`/api/v3/memories?limit=1&cursor=${page.body.nextCursor}`
		);
		expect(next.body.items[0].text).toBe("Writes in Italian.");

		const params = { id: first.body.id as string };
		const changed = await ask(owner.app, memory.PATCH, one(params.id), {
			method: "PATCH",
			params,
			body: { text: "Prefers metric units, except screens." },
		});
		expect(changed.body.text).toContain("screens");
		const removed = await ask(owner.app, memory.DELETE, one(params.id), {
			method: "DELETE",
			params,
		});
		expect(removed.status).toBe(204);
	});

	it("skips none when each page is removed after it is read", async () => {
		for (const text of ["One.", "Two.", "Three."]) await add(text);
		const read: string[] = [];
		for (let cursor = "", more = true; more;) {
			const page = await ask(owner.app, memories.GET, `/api/v3/memories?limit=2${cursor}`);
			for (const item of page.body.items) {
				read.push(item.text);
				const params = { id: item.id as string };
				await ask(owner.app, memory.DELETE, one(params.id), { method: "DELETE", params });
			}
			more = page.body.nextCursor !== null;
			cursor = `&cursor=${page.body.nextCursor}`;
		}
		expect(read).toEqual(["One.", "Two.", "Three."]);
	});

	it("marks what no longer fits the prompt, and refuses when full", async () => {
		const rows = Array.from({ length: 200 }, (_, index) => ({
			_id: new ObjectId(),
			userId: owner.user._id,
			text: `Fact ${index} ${"x".repeat(100)}`,
			source: "user" as const,
			createdAt: new Date(index * 1000),
			updatedAt: new Date(index * 1000),
		}));
		await collections.memories.insertMany(rows);
		const listed = await ask(owner.app, memories.GET, "/api/v3/memories?limit=200");
		expect(listed.body.items[0].inPrompt).toBe(false);
		expect(listed.body.items[199].inPrompt).toBe(true);
		const full = await add("One more.");
		expect(full.body.code).toBe("limit_reached");
	});

	it("is the user's own", async () => {
		const params = { id: (await add("Mine.")).body.id as string };
		const changed = await ask(other.app, memory.PATCH, one(params.id), {
			method: "PATCH",
			params,
			body: { text: "Theirs." },
		});
		expect(changed.status).toBe(404);
		const removed = await ask(other.app, memory.DELETE, one(params.id), {
			method: "DELETE",
			params,
		});
		expect(removed.status).toBe(404);
		expect((await ask(other.app, memories.GET, "/api/v3/memories")).body.items).toEqual([]);
		expect((await ask(owner.signedOut, memories.GET, "/api/v3/memories")).status).toBe(401);
		expect((await add("x", owner.signedOut)).status).toBe(401);
	});

	it("stops when memory is off, except for removing", async () => {
		const params = { id: (await add("Kept.")).body.id as string };
		state.memory = false;
		expect((await ask(owner.app, memories.GET, "/api/v3/memories")).status).toBe(404);
		expect((await add("No.")).status).toBe(404);
		const changed = await ask(owner.app, memory.PATCH, one(params.id), {
			method: "PATCH",
			params,
			body: { text: "No." },
		});
		expect(changed.status).toBe(404);
		const removed = await ask(owner.app, memory.DELETE, one(params.id), {
			method: "DELETE",
			params,
		});
		expect(removed.status).toBe(204);
	});
});

const document = (name: string, extra = "") =>
	`---\nname: ${name}\ndescription: Does ${name}.\n${extra}---\n\nSteps.\n`;
const create = (content: string, who = owner.app) =>
	ask(who, skills.POST, "/api/v3/skills", { method: "POST", body: { content } });
const at = (id: string) => `/api/v3/skills/${id}`;

async function deploymentSkill() {
	const listed = await ask(owner.app, skills.GET, "/api/v3/skills?limit=500");
	return listed.body.items.find((item: { scope: string }) => item.scope === "deployment");
}

async function imported() {
	const zip = zipSync({
		"SKILL.md": strToU8(document("zipped")),
		"scripts/run.py": strToU8("print(1)"),
		"assets/logo.bin": new Uint8Array([0, 255, 254]),
	});
	const form = new FormData();
	form.append("file", new File([new Uint8Array(zip)], "zipped.zip"));
	return ask(owner.app, importing.POST, "/api/v3/skills/import", { method: "POST", body: form });
}

describe("skills", () => {
	it("adds, lists the user's before the deployment's, reads, switches and removes", async () => {
		const made = await create(document("mine"));
		expect(made.status).toBe(201);
		expect(made.body).toMatchObject({ name: "mine", scope: "user", enabled: true });
		const listed = await ask(owner.web, skills.GET, "/api/v3/skills?limit=500");
		expect(listed.body.items[0].name).toBe("mine");
		expect(listed.body.items.length).toBeGreaterThan(1);
		const params = { id: made.body.id as string };
		const read = await ask(owner.app, skill.GET, at(params.id), { params });
		expect(read.body.content).toContain("Steps.");
		const off = await ask(owner.app, skill.PATCH, at(params.id), {
			method: "PATCH",
			params,
			body: { enabled: false },
		});
		expect(off.body).toMatchObject({ enabled: false, name: "mine" });
		const removed = await ask(owner.app, skill.DELETE, at(params.id), {
			method: "DELETE",
			params,
		});
		expect(removed.status).toBe(204);
	});

	it("skips none when each page's own skills are removed after it is read", async () => {
		for (const name of ["aa", "bb", "cc"]) await create(document(name));
		const all = await ask(owner.app, skills.GET, "/api/v3/skills?limit=500");
		const read: string[] = [];
		for (let cursor = "", more = true; more;) {
			const page = await ask(owner.app, skills.GET, `/api/v3/skills?limit=2${cursor}`);
			for (const item of page.body.items) {
				read.push(item.name);
				if (item.scope !== "user") continue;
				const params = { id: item.id as string };
				await ask(owner.app, skill.DELETE, at(params.id), { method: "DELETE", params });
			}
			more = page.body.nextCursor !== null;
			cursor = `&cursor=${page.body.nextCursor}`;
		}
		expect(read).toEqual(all.body.items.map((item: { name: string }) => item.name));
	});

	it("refuses a taken name and a bad document without the parser's words", async () => {
		await create(document("twice"));
		expect((await create(document("twice"))).body.code).toBe("conflict");
		const bad = await create("---\nname: [\n---\nx");
		expect(bad.body).toMatchObject({
			code: "invalid_request",
			detail: "frontmatter is not valid YAML",
		});
		const form = new FormData();
		form.append("file", new File(["nope"], "x.zip"));
		const zip = await ask(owner.app, importing.POST, "/api/v3/skills/import", {
			method: "POST",
			body: form,
		});
		expect(zip.body.detail).toBe("not a valid zip archive");
	});

	it("shows the web interface the parser's reason", async () => {
		const bad = await ask(owner.web, skills.POST, "/api/v3/skills", {
			method: "POST",
			body: { content: "---\nname: [\n---\nx" },
		});
		expect(bad.body.detail).toMatch(/^frontmatter is not valid YAML.{5,}/s);
	});

	it("imports a zip and reads and removes its files", async () => {
		const made = await imported();
		expect(made.status).toBe(201);
		expect(made.body.files.sort()).toEqual(["assets/logo.bin", "scripts/run.py"]);
		const params = { id: made.body.id as string };
		const file = (path: string) => `${at(params.id)}/files?path=${encodeURIComponent(path)}`;
		const script = await ask(owner.app, files.GET, file("scripts/run.py"), { params });
		expect(script.body).toEqual({
			path: "scripts/run.py",
			content: "print(1)",
			encoding: "utf-8",
		});
		const binary = await ask(owner.app, files.GET, file("assets/logo.bin"), { params });
		expect(binary.body.encoding).toBe("base64");
		for (const handler of [files.GET, files.DELETE]) {
			const stranger = await ask(other.app, handler, file("scripts/run.py"), {
				method: handler === files.GET ? "GET" : "DELETE",
				params,
			});
			expect(stranger.status).toBe(404);
		}
		const removed = await ask(owner.app, files.DELETE, file("scripts/run.py"), {
			method: "DELETE",
			params,
		});
		expect(removed.body.files).toEqual(["assets/logo.bin"]);
		const gone = await ask(owner.app, files.GET, file("scripts/run.py"), { params });
		expect(gone.status).toBe(404);
	});

	it("keeps a user's skill from another user and from the signed out", async () => {
		const params = { id: (await create(document("private"))).body.id as string };
		for (const [handler, method, body] of [
			[skill.GET, "GET", undefined],
			[skill.PATCH, "PATCH", { enabled: false }],
			[skill.DELETE, "DELETE", undefined],
		] as const) {
			const res = await ask(other.app, handler, at(params.id), { method, params, body });
			expect(res.status).toBe(404);
		}
		expect((await ask(owner.signedOut, skills.GET, "/api/v3/skills")).status).toBe(401);
		expect((await create(document("x"), owner.signedOut)).status).toBe(401);
	});

	it("lets anybody read a deployment skill and nobody change it, an administrator included", async () => {
		const shared = await deploymentSkill();
		const params = { id: shared.id as string };
		expect((await ask(other.app, skill.GET, at(params.id), { params })).status).toBe(200);
		for (const [handler, method, body] of [
			[skill.PATCH, "PATCH", { enabled: false }],
			[skill.DELETE, "DELETE", undefined],
		] as const) {
			const res = await owner.web(handler, at(params.id), {
				method,
				params,
				body,
				locals: { isAdmin: true },
			});
			expect(res.status).toBe(403);
		}
		expect(await collections.skills.countDocuments({ _id: new ObjectId(params.id) })).toBe(1);
	});
});

describe("one skill name written twice at once", () => {
	const content = (name: string) => `---\nname: ${name}\ndescription: D.\n---\nBody.`;
	const create = (name: string) =>
		ask(owner.app, skills.POST, "/api/v3/skills", {
			method: "POST",
			body: { content: content(name) },
		});
	const zipped = (name: string) => {
		const form = new FormData();
		const zip = zipSync({ "SKILL.md": strToU8(content(name)) });
		form.set("file", new File([new Uint8Array(zip)], "s.zip"));
		return ask(owner.app, importing.POST, "/api/v3/skills/import", { method: "POST", body: form });
	};

	const expectOneRefused = (answers: { status: number; body: { code?: string } }[]) => {
		const refused = answers.filter((answer) => answer.status >= 300);
		expect(refused).toHaveLength(1);
		expect(refused[0].status).toBe(409);
		expect(refused[0].body.code).toBe("conflict");
	};

	it("answers conflict on create, import and rename", async () => {
		for (let round = 0; round < 8; round++) {
			expectOneRefused(await Promise.all([create(`made-${round}`), create(`made-${round}`)]));
			expectOneRefused(await Promise.all([zipped(`zip-${round}`), zipped(`zip-${round}`)]));
			const ids = [
				(await create(`from-a-${round}`)).body.id as string,
				(await create(`from-b-${round}`)).body.id as string,
			];
			expectOneRefused(
				await Promise.all(
					ids.map((id) =>
						ask(owner.app, skill.PATCH, `/api/v3/skills/${id}`, {
							method: "PATCH",
							params: { id },
							body: { content: content(`to-${round}`) },
						})
					)
				)
			);
		}
	});
});
