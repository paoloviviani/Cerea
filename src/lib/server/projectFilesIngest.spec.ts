/**
 * Project files end to end below the HTTP layer, against a real Postgres: a
 * file added by a member is read and embedded behind the upload, shows up in
 * the passages every member's chat is given (as the project's owner, not as
 * the member), a pinned file's whole text rides the prompt, past chats are
 * kept out while their switch is off, and removing a file removes its
 * passages. The embedder and the reader are stubs; the pipeline is real.
 *
 *   TEST_DATABASE_URL=postgresql://gw:pw@127.0.0.1:55442/gw \
 *     npx vitest run --project=server --no-file-parallelism \
 *     src/lib/server/projectFilesIngest.spec.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { Pool } from "pg";
import { collections, ready } from "#lib/server/database.ts";
import { removeBlobs } from "#lib/server/blobs/testing.ts";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const { embedMock, extractMock } = vi.hoisted(() => ({ embedMock: vi.fn(), extractMock: vi.fn() }));

vi.mock("$env/dynamic/private", async () => {
	const { readFileSync } = await import("node:fs");
	const { parse } = await import("dotenv");
	const fromFile = parse(readFileSync(`${process.cwd()}/.env`, "utf-8"));
	const env: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(fromFile)) {
		if (!key.startsWith("PUBLIC_")) env[key] = value;
	}
	env.MONGODB_URL = process.env.TEST_MONGODB_URL;
	Object.defineProperty(env, "CHAT_PG_URL", {
		get: () => process.env.CHAT_PG_URL,
		enumerable: true,
	});
	return { env };
});
vi.mock("#lib/server/knowledge/embed.ts", () => ({ embed: embedMock }));
vi.mock("#lib/server/files/extractDocument.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/files/extractDocument.ts")>()),
	NO_READER_MESSAGE: "no reader",
	resolveExtractorModel: async () => "reader",
	extractDocument: extractMock,
}));
vi.mock("#lib/server/admin.ts", () => ({
	callerIdentity: async (locals: App.Locals) => ({
		email: locals.user?.email ?? null,
		groups: [],
		isAdmin: false,
	}),
}));

/** Deterministic and 384 wide: the same text always embeds the same, and similar text is near. */
function vectorFor(text: string): number[] {
	const v = Array.from({ length: 384 }, () => 0.01);
	for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
		let h = 7;
		for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) % 384;
		v[h] += 1;
	}
	return v;
}

describe.skipIf(!TEST_DATABASE_URL)("project files, with the real pipeline", () => {
	let pg: Pool;
	const dbName = `cerea_pfiles_${process.pid}`;
	let files: typeof import("#lib/server/projectFiles.ts");
	let projects: typeof import("#lib/server/projects.ts");
	let migration: typeof import("#lib/server/projectFilesMigration.ts");

	async function waitFor(cond: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
		const start = Date.now();
		for (;;) {
			if (await cond()) return;
			if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for background work");
			await new Promise((r) => setTimeout(r, 50));
		}
	}

	const chunkCount = async (storeId: ObjectId) =>
		(
			await pg.query(
				"SELECT count(*)::int AS n FROM knowledge_chunks WHERE store_id = ANY($1::uuid[])",
				[[toUuid(storeId.toString())]]
			)
		).rows[0].n as number;
	const toUuid = (id: string) => {
		const hex = id + "00000000";
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	};

	beforeAll(async () => {
		const admin = new Pool({ connectionString: TEST_DATABASE_URL });
		await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
		await admin.query(`CREATE DATABASE ${dbName}`);
		await admin.end();
		const url = new URL(TEST_DATABASE_URL as string);
		url.pathname = `/${dbName}`;
		pg = new Pool({ connectionString: url.toString() });
		await pg.query("CREATE EXTENSION IF NOT EXISTS vector");
		process.env.CHAT_PG_URL = url.toString();
		await ready;
		const { ensureSchema } = await import("#lib/server/knowledge/db.ts");
		await ensureSchema();
		files = await import("#lib/server/projectFiles.ts");
		projects = await import("#lib/server/projects.ts");
		migration = await import("#lib/server/projectFilesMigration.ts");
	}, 60_000);

	afterAll(async () => {
		await removeBlobs({});
		for (const name of [
			"vectorStores",
			"knowledgeDocuments",
			"knowledgeConfig",
			"projects",
			"projectDocuments",
		] as const) {
			await collections[name].deleteMany({});
		}
		const { knowledgePool } = await import("#lib/server/knowledge/db.ts");
		await knowledgePool().end();
		await pg.end();
		const admin = new Pool({ connectionString: TEST_DATABASE_URL });
		await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
		await admin.end();
	});

	beforeEach(async () => {
		embedMock.mockReset();
		embedMock.mockImplementation(async (_t: string, _m: string, texts: string[]) =>
			texts.map(vectorFor)
		);
		extractMock.mockReset();
		for (const name of [
			"vectorStores",
			"knowledgeDocuments",
			"knowledgeConfig",
			"projects",
		] as const) {
			await collections[name].deleteMany({});
		}
		await removeBlobs({});
		await collections.knowledgeConfig.insertOne({
			enabled: true,
			embeddingModel: "embed-test",
			chunkChars: 1200,
			chunkOverlap: 150,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await pg.query("DELETE FROM knowledge_chunks");
	});

	async function makeProject() {
		const ownerId = new ObjectId();
		const memberId = new ObjectId();
		const project = {
			_id: new ObjectId(),
			userId: ownerId,
			name: "Pipeline",
			instructions: "",
			knowledgeBaseIds: [],
			indexPastChats: false,
			retrievalLimit: 6,
			shares: [{ kind: "user", email: "member@example.org", createdAt: new Date() }],
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		await collections.projects.insertOne(project as never);
		return {
			ownerId,
			memberId,
			project: project as never as import("#lib/types/Project.ts").Project,
		};
	}

	const ask = (
		project: import("#lib/types/Project.ts").Project,
		user: ObjectId,
		question: string
	) =>
		projects.projectContext({
			project,
			question,
			token: "member-token",
			locals: { user: { _id: user, email: "member@example.org" } } as unknown as App.Locals,
		});

	it("reads and embeds a member's file behind the upload, then every member's chat can search it", async () => {
		const { ownerId, memberId, project } = await makeProject();
		const body = "The ferry to Elba leaves from Piombino at nine. ".repeat(10);
		const row = await files.addProjectFile({
			project,
			file: new File([body], "ferry.md", { type: "text/markdown" }),
			userId: memberId,
			token: "member-token",
		});
		expect(row.status).toBe("pending");
		await waitFor(async () => {
			const current = await collections.knowledgeDocuments.findOne({ _id: row._id });
			return current?.status === "ready";
		});
		const ready = await collections.knowledgeDocuments.findOne({ _id: row._id });
		expect(ready?.text).toContain("Piombino");
		expect(ready?.chunkCount).toBeGreaterThan(0);
		expect(embedMock.mock.calls[0][0]).toBe("member-token"); // billed to the member who added it

		const stored = (await collections.projects.findOne({
			_id: project._id,
		})) as never as import("#lib/types/Project.ts").Project;
		const space = await collections.vectorStores.findOne({
			_id: new ObjectId(stored.memoryBaseId),
		});
		expect(space?.ownerId).toStrictEqual(ownerId);

		// The member's own chat finds it, though the space belongs to the owner and is not shared.
		const context = (await ask(stored, memberId, "when does the ferry to Elba leave")) ?? "";
		expect(context).toContain("this project's files");
		expect(context).toContain("ferry.md");
		expect(context).toContain("Piombino");
		// Searched, not pinned: the whole text is not sent beyond the passages.
		expect(context).not.toContain("Pinned project files");
	});

	it("a file the assistant adds with the tool is searched by every member's chat, replaced, and removed", async () => {
		const { createKnowledgeFileBuiltins } =
			await import("#lib/server/textGeneration/builtinTools/knowledgeFilesTool.ts");
		const { ownerId, memberId, project } = await makeProject();
		const tools = createKnowledgeFileBuiltins({ project, token: "member-token" });
		const run = (name: string, args: Record<string, unknown>) =>
			tools
				.find((tool) => tool.name === name)
				?.execute(args, {
					uuid: "u",
					toolCallId: "c",
					userId: memberId,
					conversationId: new ObjectId(),
				} as never);
		const fresh = async () =>
			(await collections.projects.findOne({
				_id: project._id,
			})) as never as import("#lib/types/Project.ts").Project;

		const added = await run("add_knowledge_file", {
			name: "Ferries",
			text: "The ferry to Elba leaves from Piombino at nine. ".repeat(10),
		});
		expect(added).toHaveProperty("resultText");
		// The tool waited for the reading and indexing: it is already searchable.
		const [row] = await files.listProjectFileRows(await fresh());
		expect(row.status).toBe("ready");
		expect(row.projectFile).toMatchObject({ origin: "assistant", pinned: false });
		expect(row.projectFile?.addedByUserId.toString()).toBe(memberId.toString());
		expect(embedMock.mock.calls[0][0]).toBe("member-token");
		// Another member's chat finds it, as the project, with nothing pinned.
		const context = (await ask(await fresh(), memberId, "when does the ferry to Elba leave")) ?? "";
		expect(context).toContain("Ferries.md");
		expect(context).toContain("Piombino");
		expect(context).not.toContain("Pinned project files");

		// Replaced: the new text is what is found; the old is gone.
		await run("replace_knowledge_file", {
			name: "Ferries.md",
			text: "The hydrofoil to Giglio leaves from Porto Santo Stefano at noon. ".repeat(10),
		});
		const rows = await files.listProjectFileRows(await fresh());
		expect(rows).toHaveLength(1);
		const after =
			(await ask(await fresh(), memberId, "when does the hydrofoil to Giglio leave")) ?? "";
		expect(after).toContain("Giglio");
		expect(after).not.toContain("Piombino");

		// Removed by the member whose chat it was: its passages go too.
		await files.removeProjectFile({
			project: await fresh(),
			id: rows[0]._id.toString(),
			userId: memberId,
			owned: false,
		});
		expect(await files.listProjectFileRows(await fresh())).toHaveLength(0);
		expect(await chunkCount(rows[0].storeId)).toBe(0);
		void ownerId;
	});

	it("sends a pinned file in full whatever the question, and stops when it is unpinned", async () => {
		const { ownerId, project } = await makeProject();
		const row = await files.addProjectFile({
			project,
			file: new File(["Always answer in rhyme."], "rules.md", { type: "text/markdown" }),
			userId: ownerId,
			token: "t",
		});
		await waitFor(
			async () =>
				(await collections.knowledgeDocuments.findOne({ _id: row._id }))?.status === "ready"
		);
		const stored = (await collections.projects.findOne({
			_id: project._id,
		})) as never as import("#lib/types/Project.ts").Project;
		await files.setFilePinned({
			project: stored,
			id: row._id.toString(),
			pinned: true,
			userId: ownerId,
			owned: true,
		});
		expect(await ask(stored, ownerId, "something unrelated entirely")).toContain(
			"## rules.md\nAlways answer in rhyme."
		);
		await files.setFilePinned({
			project: stored,
			id: row._id.toString(),
			pinned: false,
			userId: ownerId,
			owned: true,
		});
		expect((await ask(stored, ownerId, "something unrelated entirely")) ?? "").not.toContain(
			"Pinned project files"
		);
	});

	it("keeps a pinned file readable when its embedding fails, with the reason on its row", async () => {
		const { ownerId, project } = await makeProject();
		embedMock.mockRejectedValue(new Error("embedder is down"));
		const row = await files.addProjectFile({
			project,
			file: new File(["Text that was read but not embedded."], "r.md", { type: "text/markdown" }),
			userId: ownerId,
			token: "t",
		});
		await waitFor(
			async () =>
				(await collections.knowledgeDocuments.findOne({ _id: row._id }))?.status === "failed"
		);
		const stored = (await collections.projects.findOne({
			_id: project._id,
		})) as never as import("#lib/types/Project.ts").Project;
		await files.setFilePinned({
			project: stored,
			id: row._id.toString(),
			pinned: true,
			userId: ownerId,
			owned: true,
		});
		expect(await ask(stored, ownerId, "q")).toContain("Text that was read but not embedded.");
		const failed = await collections.knowledgeDocuments.findOne({ _id: row._id });
		expect(failed?.error).toBeTruthy();
	});

	it("keeps past-chat transcripts out of the prompt, and finds them with the tool, minus the current chat", async () => {
		const { ownerId, project } = await makeProject();
		const row = await files.addProjectFile({
			project,
			file: new File(["Quarterly budget figures for the harbour project."], "budget.md", {
				type: "text/markdown",
			}),
			userId: ownerId,
			token: "t",
		});
		await waitFor(
			async () =>
				(await collections.knowledgeDocuments.findOne({ _id: row._id }))?.status === "ready"
		);
		const earlier = new ObjectId();
		const current = new ObjectId();
		const stored = (await collections.projects.findOne({
			_id: project._id,
		})) as never as import("#lib/types/Project.ts").Project;
		const { addText } = await import("#lib/server/knowledge/service.ts");
		await addText(stored.memoryBaseId as string, await projects.asOwner(ownerId), "t", {
			text: "Asked: harbour budget figures quarterly\n\nAnswered: we spent a lot on the harbour budget",
			title: "An earlier chat",
			source_ref: `chat:conversation:${earlier}`,
		});
		await addText(stored.memoryBaseId as string, await projects.asOwner(ownerId), "t", {
			text: "Asked: harbour budget figures quarterly\n\nAnswered: the current chat's own harbour budget turn",
			title: "The current chat",
			source_ref: `chat:conversation:${current}`,
		});

		for (const indexPastChats of [false, true]) {
			const context =
				(await ask({ ...stored, indexPastChats }, ownerId, "harbour budget figures")) ?? "";
			expect(context).toContain("this project's files");
			expect(context).not.toContain("past conversations");
			expect(context).not.toContain("An earlier chat");
		}

		await collections.conversations.insertMany([
			{
				_id: earlier,
				userId: ownerId,
				title: "An earlier chat",
				projectId: project._id,
				updatedAt: new Date(),
				createdAt: new Date(),
				messages: [],
			},
			{
				_id: current,
				userId: ownerId,
				title: "The current chat",
				projectId: project._id,
				updatedAt: new Date(),
				createdAt: new Date(),
				messages: [],
			},
		] as never);
		const hits = await projects.searchPastChats({
			project: stored,
			caller: await projects.asOwner(ownerId),
			token: "t",
			query: "harbour budget figures",
			limit: 5,
			excludeConversationId: current,
		});
		// Only transcripts (not budget.md), and never the chat it is asked from.
		expect(hits.map((hit) => hit.title)).toEqual(["An earlier chat"]);
		expect(hits[0].own).toBe(true);
		await collections.conversations.deleteMany({ _id: { $in: [earlier, current] } });
	});

	it("removes a file's passages with the file, and indexes migrated documents once a member asks", async () => {
		const { ownerId, project } = await makeProject();
		const row = await files.addProjectFile({
			project,
			file: new File(["Passages that will go away with their file."], "gone.md", {
				type: "text/markdown",
			}),
			userId: ownerId,
			token: "t",
		});
		await waitFor(
			async () =>
				(await collections.knowledgeDocuments.findOne({ _id: row._id }))?.status === "ready"
		);
		const stored = (await collections.projects.findOne({
			_id: project._id,
		})) as never as import("#lib/types/Project.ts").Project;
		const storeId = new ObjectId(stored.memoryBaseId);
		expect(await chunkCount(storeId)).toBeGreaterThan(0);
		await files.removeProjectFile({
			project: stored,
			id: row._id.toString(),
			userId: ownerId,
			owned: true,
		});
		expect(await chunkCount(storeId)).toBe(0);
		expect(await collections.knowledgeDocuments.countDocuments({ storeId })).toBe(0);

		// A migrated document: pinned and readable at once, embedded when a member is here.
		const key = `project:${stored._id}`;
		const { store } = await import("#lib/server/files/uploadFile.ts");
		await store(`${key}-s`, Buffer.from("legacy original"), {
			conversation: key,
			mime: "text/plain",
			messageId: "m1",
			sha: "s",
		});
		const legacyId = new ObjectId();
		await store(`${key}-x`, Buffer.from("Legacy text about lighthouses."), {
			conversation: key,
			mime: "text/markdown",
			messageId: legacyId.toString(),
			sha: "x",
			extractedFrom: "s",
		});
		await collections.projectDocuments.insertOne({
			_id: legacyId,
			projectId: stored._id,
			name: "legacy.md",
			mime: "text/plain",
			bytes: 15,
			sha: "s",
			extractedSha: "x",
			chars: 30,
			status: "ready",
			addedByUserId: ownerId,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect(await migration.migrateProjectDocuments(stored)).toBe(1);
		expect(await ask(stored, ownerId, "q")).toContain("Legacy text about lighthouses.");
		// The turn above already started it (a reader who is here pays); asking again starts nothing twice.
		expect(await files.kickDeferredIndexing(stored, "member-token")).toBeLessThanOrEqual(1);
		await waitFor(
			async () =>
				(await collections.knowledgeDocuments.findOne({ sourceRef: `legacy-document:${legacyId}` }))
					?.status === "ready"
		);
		expect(await chunkCount(storeId)).toBeGreaterThan(0);
		expect(await ask(stored, ownerId, "lighthouses")).toContain("this project's files");
	});
});
