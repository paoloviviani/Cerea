/**
 * The derived-data invariant, against a real Postgres and a real Mongo.
 *
 * Everything that says "gone" here is asserted on the rows themselves — a
 * `SELECT count(*)` on `knowledge_chunks`, not "a search no longer finds it" —
 * because the erasure promise is about the passage text sitting in the table,
 * and retrievability is a weaker claim.
 *
 * Gated on `TEST_DATABASE_URL` (skipped without it), and on `TEST_MONGODB_URL`
 * for the chat's own database. Against the box's throwaway pgvector container
 * (one already running on 127.0.0.1:55442 is reused; the suite makes its own
 * database inside it and never touches the others):
 *
 *   TEST_DATABASE_URL=postgresql://gw:pw@127.0.0.1:55442/gw \
 *   TEST_MONGODB_URL=mongodb://127.0.0.1:8801 \
 *     npx vitest run --project=server --no-file-parallelism \
 *     src/lib/server/knowledge/deleteDerived.spec.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { Pool } from "pg";
import { collections, ready } from "#lib/server/database.ts";
import { putBlob, removeBlobs } from "#lib/server/blobs/testing.ts";
import { ownerKeysFor } from "#lib/server/identity/personKey.ts";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const { embedMock } = vi.hoisted(() => ({ embedMock: vi.fn() }));

// The store's connection string is read from SvelteKit's private env per
// call; in vitest that is whatever this suite puts in process.env.
// The suite-wide setup mocks this module (Mongo from TEST_MONGODB_URL); this
// repeats that and adds the store's connection string, which the suite only
// knows once its own database exists — hence the getter.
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
vi.mock("./embed", () => ({ embed: embedMock }));
vi.mock("#lib/server/files/extractDocument.ts", async (importOriginal) => ({
	// The rest (documentMime, which the upload sniffing calls) stays real
	...(await importOriginal<typeof import("#lib/server/files/extractDocument.ts")>()),
	NO_READER_MESSAGE: "no reader",
	resolveExtractorModel: async () => "reader",
	isExtractableDocument: () => false,
	extractDocument: vi.fn(),
}));
vi.mock("#lib/server/admin.ts", () => ({
	callerIdentity: async (locals: App.Locals) => ({
		email: locals.user?.email ?? null,
		groups: [],
		isAdmin: false,
	}),
}));

/** Positive, deterministic, 384 wide: the same text always embeds the same. */
function vectorFor(text: string): number[] {
	let h = 7;
	for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 9973;
	return Array.from({ length: 384 }, (_, i) => ((h + i * 13) % 100) / 100 + 0.01);
}

describe.skipIf(!TEST_DATABASE_URL)("deleteDerived and the knowledge lifecycle", () => {
	let pg: Pool;
	let svc: typeof import("./service");
	let derived: typeof import("./deleteDerived");
	let sweep: typeof import("./orphanSweep");
	const dbName = `cerea_ragcleanup_${process.pid}`;

	const caller = (userId: ObjectId, email = "owner@example.org") => ({
		userId,
		email,
		groups: [],
		isAdmin: false,
	});

	/** The caller as a request makes it: with every key this user's rows may carry (ADR 0161). */
	const signedIn = async (userId: ObjectId) => ({
		...caller(userId),
		ownerKeys: await ownerKeysFor(userId),
	});

	async function chunkCount(where: string, ids: ObjectId[]): Promise<number> {
		const uuids = ids.map((id) => svcToUuid(id));
		const res = await pg.query(`SELECT count(*)::int AS n FROM knowledge_chunks WHERE ${where}`, [
			uuids,
		]);
		return res.rows[0].n;
	}
	const svcToUuid = (id: ObjectId) => {
		const hex = id.toString() + "00000000";
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	};
	const chunksOfDocs = (ids: ObjectId[]) => chunkCount("document_id = ANY($1::uuid[])", ids);
	const chunksOfStores = (ids: ObjectId[]) => chunkCount("store_id = ANY($1::uuid[])", ids);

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
		svc = await import("./service");
		derived = await import("./deleteDerived");
		sweep = await import("./orphanSweep");
		await collections.knowledgeDocuments.createIndex(
			{ storeId: 1, sourceRef: 1 },
			{ unique: true, partialFilterExpression: { sourceRef: { $type: "string" } } }
		);
	}, 60_000);

	afterAll(async () => {
		// The Mongo is shared with every other spec file: leave nothing of ours.
		await removeBlobs({});
		for (const name of [
			"vectorStores",
			"knowledgeDocuments",
			"knowledgeConfig",
			"projects",
			"conversations",
			"users",
			"erasures",
		] as const) {
			await collections[name].deleteMany({});
		}
		const { knowledgePool } = await import("./db");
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
		await collections.vectorStores.deleteMany({});
		await collections.knowledgeDocuments.deleteMany({});
		await collections.knowledgeConfig.deleteMany({});
		await collections.projects.deleteMany({});
		await collections.conversations.deleteMany({});
		await collections.users.deleteMany({});
		await collections.erasures.deleteMany({});
		await removeBlobs({});
		await removeBlobs({});
		await collections.knowledgeConfig.insertOne({
			enabled: true,
			embeddingModel: "embed-test",
			chunkChars: 1200,
			chunkOverlap: 150,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const { ensureSchema } = await import("./db");
		await ensureSchema();
		await pg.query("DELETE FROM knowledge_chunks");
	});

	function need<T>(value: T | null | undefined): T {
		if (value === null || value === undefined) throw new Error("expected a value");
		return value;
	}

	const longText = (seed: string) =>
		`${seed}: ` + "A sentence about the quarterly plan and its risks. ".repeat(12);

	async function makeStore(owner: ObjectId) {
		const made = await svc.createStore(await signedIn(owner), { name: "store" });
		return new ObjectId(made.id);
	}

	async function indexTranscript(store: ObjectId, owner: ObjectId, conv: ObjectId, seed: string) {
		await svc.addText(store.toString(), await signedIn(owner), "tok", {
			text: longText(seed),
			title: "chat",
			source_ref: derived.conversationSourceRef(conv),
		});
	}

	async function docFor(store: ObjectId, conv: ObjectId) {
		return collections.knowledgeDocuments.findOne({
			storeId: store,
			sourceRef: derived.conversationSourceRef(conv),
		});
	}

	// -- M1 ---------------------------------------------------------------------

	describe("deleting a conversation (M1)", () => {
		it("removes its transcript's chunks and row in any base, and only its own", async () => {
			const owner = new ObjectId();
			const storeA = await makeStore(owner);
			const storeB = await makeStore(owner);
			const gone = new ObjectId();
			const kept = new ObjectId();
			const keptElsewhere = new ObjectId();
			await indexTranscript(storeA, owner, gone, "gone");
			await indexTranscript(storeA, owner, kept, "kept");
			// The same handle shape in a different base: a conversation's
			// transcript lives in whichever base its project pointed at.
			await indexTranscript(storeB, owner, keptElsewhere, "elsewhere");
			const goneDoc = await docFor(storeA, gone);
			const keptDoc = await docFor(storeA, kept);
			expect(await chunksOfDocs([need(goneDoc)._id])).toBeGreaterThan(0);

			const { deleteConversationStorage } = await import("#lib/server/conversationStorage.ts");
			await deleteConversationStorage(gone);

			expect(await docFor(storeA, gone)).toBeNull();
			expect(await chunksOfDocs([need(goneDoc)._id])).toBe(0);
			expect(await docFor(storeA, kept)).not.toBeNull();
			expect(await chunksOfDocs([need(keptDoc)._id])).toBeGreaterThan(0);
			expect(await docFor(storeB, keptElsewhere)).not.toBeNull();
		});

		it("finds the transcript in a base other than the deleter's own, and handles the bulk form", async () => {
			const projectOwner = new ObjectId();
			const store = await makeStore(projectOwner);
			const a = new ObjectId();
			const b = new ObjectId();
			await indexTranscript(store, projectOwner, a, "a");
			await indexTranscript(store, projectOwner, b, "b");
			const { deleteConversationStorage } = await import("#lib/server/conversationStorage.ts");
			await deleteConversationStorage([a, b]);
			expect(await collections.knowledgeDocuments.countDocuments({ storeId: store })).toBe(0);
			expect(await chunksOfStores([store])).toBe(0);
		});

		it("is a no-op, not an error, when there is nothing indexed", async () => {
			const { deleteConversationStorage } = await import("#lib/server/conversationStorage.ts");
			await expect(deleteConversationStorage(new ObjectId())).resolves.toBeUndefined();
		});
	});

	// -- the function -------------------------------------------------------------

	describe("deleteDerived", () => {
		it("is idempotent: twice is the same as once", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const conv = new ObjectId();
			await indexTranscript(store, owner, conv, "x");
			await derived.deleteDerived({ conversationId: conv });
			await expect(derived.deleteDerived({ conversationId: conv })).resolves.toEqual({
				documents: 0,
				files: 0,
			});
			await expect(
				derived.deleteDerived({ storeIds: store, dropStores: true })
			).resolves.toBeDefined();
			await expect(
				derived.deleteDerived({ storeIds: store, dropStores: true })
			).resolves.toBeDefined();
		});

		it("deletes chunks before it deletes rows: a failure leaves the rows to retry from", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const conv = new ObjectId();
			await indexTranscript(store, owner, conv, "y");
			const doc = need(await docFor(store, conv));
			const spy = vi.spyOn(collections.blobStore, "deleteMany");
			await collections.knowledgeDocuments.updateOne(
				{ _id: doc._id },
				{ $set: { fileId: new ObjectId() } }
			);
			spy.mockResolvedValueOnce({
				deleted: 0,
				failed: [{ id: new ObjectId(), error: new Error("disk on fire") }],
			});
			await expect(derived.deleteDerived({ documentIds: doc._id })).rejects.toThrow("disk on fire");
			spy.mockRestore();
			// The passages are gone (nothing retrievable), the row remains (findable).
			expect(await chunksOfDocs([doc._id])).toBe(0);
			expect(await collections.knowledgeDocuments.countDocuments({ _id: doc._id })).toBe(1);
			// And the retry finishes it.
			await derived.deleteDerived({ documentIds: doc._id });
			expect(await collections.knowledgeDocuments.countDocuments({ _id: doc._id })).toBe(0);
		});

		it("deleting a document or a base removes the GridFS bytes too (L5)", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const up1 = await svc.storeUpload(
				{ name: "a.txt", bytes: Buffer.from(longText("file one")), mime: "text/plain" },
				owner
			);
			const up2 = await svc.storeUpload(
				{ name: "b.txt", bytes: Buffer.from(longText("file two")), mime: "text/plain" },
				owner
			);
			const d1 = await svc.attachFile(store.toString(), caller(owner), "tok", { file_id: up1.id });
			await svc.attachFile(store.toString(), caller(owner), "tok", { file_id: up2.id });
			expect(d1.status).toBe("ready");
			const fileCount = () => collections.blobStore.count("files", {});
			expect(await fileCount()).toBe(2);

			await svc.deleteDocument(store.toString(), d1.id, caller(owner));
			expect(await fileCount()).toBe(1);
			expect(await chunksOfDocs([new ObjectId(d1.id)])).toBe(0);

			await svc.deleteStore(store.toString(), caller(owner));
			expect(await fileCount()).toBe(0);
			expect(await chunksOfStores([store])).toBe(0);
			expect(await collections.vectorStores.countDocuments({ _id: store })).toBe(0);
		});

		it("keeps a file another document still points at", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const up = await svc.storeUpload(
				{ name: "a.txt", bytes: Buffer.from(longText("shared bytes")), mime: "text/plain" },
				owner
			);
			const d = await svc.attachFile(store.toString(), caller(owner), "tok", { file_id: up.id });
			const now = new Date();
			const twin = new ObjectId();
			await collections.knowledgeDocuments.insertOne({
				_id: twin,
				storeId: store,
				fileId: new ObjectId(up.id),
				title: "twin",
				chars: 0,
				chunkCount: 0,
				status: "ready",
				error: "",
				embeddingModel: null,
				indexedAt: null,
				createdAt: now,
				updatedAt: now,
			});
			await derived.deleteDerived({ documentIds: new ObjectId(d.id) });
			expect(await collections.blobStore.count("files", { _id: new ObjectId(up.id) })).toBe(1);
		});
	});

	// -- M2 -----------------------------------------------------------------------

	describe("erasing an account (M2)", () => {
		it("leaves zero chunk rows for the erased person's stores, and only theirs", async () => {
			const { runErasure } = await import("#lib/server/identity/erasure.ts");
			const person = new ObjectId();
			const other = new ObjectId();
			await collections.users.insertOne({
				_id: person,
				gatewayUserId: "gw-person",
				username: "p",
				name: "p",
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
			const mine1 = await makeStore(person);
			const mine2 = await makeStore(person);
			const theirs = await makeStore(other);
			const conv = new ObjectId();
			await indexTranscript(mine1, person, conv, "mine");
			await indexTranscript(mine2, person, new ObjectId(), "mine too");
			await indexTranscript(theirs, other, new ObjectId(), "theirs");
			const up = await svc.storeUpload(
				{ name: "p.txt", bytes: Buffer.from(longText("private file")), mime: "text/plain" },
				person
			);
			await svc.attachFile(mine1.toString(), await signedIn(person), "tok", { file_id: up.id });
			expect(await chunksOfStores([mine1, mine2])).toBeGreaterThan(0);

			const result = await runErasure("erase-1", "gw-person", []);

			expect(await chunksOfStores([mine1, mine2])).toBe(0);
			expect(
				await collections.knowledgeDocuments.countDocuments({ storeId: { $in: [mine1, mine2] } })
			).toBe(0);
			expect(
				await collections.vectorStores.countDocuments({ ownerId: { $in: [person, "gw-person"] } })
			).toBe(0);
			expect(await collections.blobStore.count("files", {})).toBe(0);
			expect(await chunksOfStores([theirs])).toBeGreaterThan(0);
			// The registry's own counts still say what went.
			expect(result.counts.vectorStores).toBe(2);
			expect(result.counts.knowledgeDocuments).toBeGreaterThanOrEqual(3);
		});

		it("also removes their conversations' transcripts from a base somebody else owns", async () => {
			const { runErasure } = await import("#lib/server/identity/erasure.ts");
			const person = new ObjectId();
			const owner = new ObjectId();
			await collections.users.insertOne({
				_id: person,
				gatewayUserId: "gw-member",
				username: "m",
				name: "m",
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
			const conv = new ObjectId();
			await collections.conversations.insertOne({
				_id: conv,
				userId: person,
				title: "t",
				model: "m",
				messages: [],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
			const shared = await makeStore(owner);
			await indexTranscript(shared, owner, conv, "member words");
			const ownerConv = new ObjectId();
			await indexTranscript(shared, owner, ownerConv, "owner words");
			await runErasure("erase-2", "gw-member", []);
			expect(await docFor(shared, conv)).toBeNull();
			expect(await docFor(shared, ownerConv)).not.toBeNull();
			const remaining = need(await docFor(shared, ownerConv))._id;
			expect(await chunksOfDocs([remaining])).toBeGreaterThan(0);
		});
	});

	// -- L6, L7, L8 ---------------------------------------------------------------

	describe("re-indexing (L6, L7)", () => {
		it("keeps the old chunks when the new embedding fails (L6)", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const conv = new ObjectId();
			await indexTranscript(store, owner, conv, "before");
			const doc = need(await docFor(store, conv));
			const before = await chunksOfDocs([doc._id]);
			expect(before).toBeGreaterThan(0);

			embedMock.mockRejectedValue(new Error("embedding provider down"));
			await svc.addText(store.toString(), caller(owner), "tok", {
				text: longText("after"),
				title: "chat",
				source_ref: derived.conversationSourceRef(conv),
			});

			expect(need(await docFor(store, conv)).status).toBe("failed");
			expect(await chunksOfDocs([doc._id])).toBe(before);
			const old = await pg.query("SELECT text FROM knowledge_chunks WHERE document_id = $1", [
				svcToUuid(doc._id),
			]);
			expect(old.rows[0].text).toContain("before");
		});

		it("replacing with empty text clears the old passages", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const conv = new ObjectId();
			await indexTranscript(store, owner, conv, "full");
			const doc = need(await docFor(store, conv));
			await svc.addText(store.toString(), caller(owner), "tok", {
				text: "   ",
				source_ref: derived.conversationSourceRef(conv),
			});
			expect(await chunksOfDocs([doc._id])).toBe(0);
		});

		it("a document deleted while its ingest is embedding leaves no chunks", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const ref = derived.conversationSourceRef(new ObjectId());
			// Land the delete after the transcript was read but before its
			// chunks commit: the post-ingest check must clean up after it.
			embedMock.mockImplementationOnce(async (_t: string, _m: string, texts: string[]) => {
				await collections.knowledgeDocuments.deleteMany({ storeId: store, sourceRef: ref });
				return texts.map(vectorFor);
			});
			await expect(
				svc.addText(store.toString(), caller(owner), "tok", {
					text: longText("doomed"),
					title: "t",
					source_ref: ref,
				})
			).rejects.toThrow();
			expect(
				await collections.knowledgeDocuments.countDocuments({ storeId: store, sourceRef: ref })
			).toBe(0);
			expect(await chunksOfStores([store])).toBe(0);
		});

		it("two concurrent indexings of one conversation leave one transcript (L7)", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const conv = new ObjectId();
			const text = longText("race");
			const go = () =>
				svc.addText(store.toString(), caller(owner), "tok", {
					text,
					title: "chat",
					source_ref: derived.conversationSourceRef(conv),
				});
			await indexTranscript(new ObjectId(), owner, new ObjectId(), "warm").catch(() => undefined);
			await Promise.all([go(), go(), go()]);
			const docs = await collections.knowledgeDocuments
				.find({ storeId: store, sourceRef: derived.conversationSourceRef(conv) })
				.toArray();
			expect(docs).toHaveLength(1);
			const single = await (async () => {
				const s2 = await makeStore(owner);
				await svc.addText(s2.toString(), caller(owner), "tok", {
					text,
					source_ref: derived.conversationSourceRef(conv),
				});
				return chunksOfStores([s2]);
			})();
			expect(await chunksOfDocs([docs[0]._id])).toBe(single);
		});
	});

	describe("the same file twice (L8)", () => {
		it("dedups by content within a base, and not across bases", async () => {
			const owner = new ObjectId();
			const storeA = await makeStore(owner);
			const storeB = await makeStore(owner);
			const bytes = Buffer.from(longText("same file"));
			const upload = () => svc.storeUpload({ name: "r.txt", bytes, mime: "text/plain" }, owner);
			const first = await svc.attachFile(storeA.toString(), caller(owner), "tok", {
				file_id: (await upload()).id,
			});
			const again = await svc.attachFile(storeA.toString(), caller(owner), "tok", {
				file_id: (await upload()).id,
			});
			expect(again.id).toBe(first.id);
			expect(await collections.knowledgeDocuments.countDocuments({ storeId: storeA })).toBe(1);
			// The redundant upload did not linger.
			expect(await collections.blobStore.count("files", {})).toBe(1);
			const inB = await svc.attachFile(storeB.toString(), caller(owner), "tok", {
				file_id: (await upload()).id,
			});
			expect(inB.id).not.toBe(first.id);
		});
	});

	// -- the sweep ----------------------------------------------------------------

	describe("the orphan sweep", () => {
		it("removes seeded orphans and leaves everything live alone", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const liveConv = new ObjectId();
			const deadConv = new ObjectId();
			await collections.conversations.insertOne({
				_id: liveConv,
				userId: owner,
				title: "live",
				model: "m",
				messages: [],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
			await indexTranscript(store, owner, liveConv, "live");
			await indexTranscript(store, owner, deadConv, "dead");
			const liveDoc = need(await docFor(store, liveConv));
			const deadDoc = need(await docFor(store, deadConv));

			// Chunks whose document, and whose whole store, no longer exist.
			const ghostDoc = new ObjectId();
			const ghostStore = new ObjectId();
			for (const [s, d] of [
				[store, ghostDoc],
				[ghostStore, new ObjectId()],
			] as const) {
				await pg.query(
					`INSERT INTO knowledge_chunks (store_id, document_id, ordinal, text, embedding, dimensions)
					 VALUES ($1, $2, 0, 'leaked passage', $3::vector, 384)`,
					[svcToUuid(s), svcToUuid(d), `[${vectorFor("x").join(",")}]`]
				);
			}

			// An unattached upload, a knowledge file with a document, and an attachment.
			const orphanUp = await svc.storeUpload(
				{ name: "o.txt", bytes: Buffer.from("orphan"), mime: "text/plain" },
				owner
			);
			const liveUp = await svc.storeUpload(
				{ name: "l.txt", bytes: Buffer.from(longText("attached")), mime: "text/plain" },
				owner
			);
			await svc.attachFile(store.toString(), caller(owner), "tok", { file_id: liveUp.id });
			const attachment = new ObjectId();
			await putBlob(
				"conv-abc",
				{ conversation: liveConv.toString() },
				Buffer.from("attachment"),
				"files",
				attachment
			);

			// Inside the grace period nothing is an orphan upload yet.
			const early = await sweep.sweepKnowledgeOrphans();
			expect(early.orphanFiles).toBe(0);
			expect(early.orphanTranscripts).toBe(1);
			// The ghost store's chunk names a document that does not exist either.
			expect(early.orphanChunkDocuments).toBe(2);
			expect(early.orphanChunkStores).toBe(1);
			expect(await collections.blobStore.count("files", { _id: new ObjectId(orphanUp.id) })).toBe(
				1
			);

			const late = await sweep.sweepKnowledgeOrphans(new Date(Date.now() + 3 * 86_400_000));
			expect(late.orphanFiles).toBe(1);
			expect(await collections.blobStore.count("files", { _id: new ObjectId(orphanUp.id) })).toBe(
				0
			);
			expect(await collections.blobStore.count("files", { _id: new ObjectId(liveUp.id) })).toBe(1);
			expect(await collections.blobStore.count("files", { _id: attachment })).toBe(1);

			expect(await collections.knowledgeDocuments.countDocuments({ _id: deadDoc._id })).toBe(0);
			expect(await chunksOfDocs([deadDoc._id, ghostDoc])).toBe(0);
			expect(await chunksOfStores([ghostStore])).toBe(0);
			expect(await chunksOfDocs([liveDoc._id])).toBeGreaterThan(0);

			// A second pass finds nothing.
			const again = await sweep.sweepKnowledgeOrphans(new Date(Date.now() + 3 * 86_400_000));
			expect(again).toEqual({
				orphanChunkDocuments: 0,
				orphanChunkStores: 0,
				orphanFiles: 0,
				orphanTranscripts: 0,
				orphanSubAgentTranscripts: 0,
				orphanDocuments: 0,
				orphanAttachments: 0,
				orphanShares: 0,
			});
		});

		it("removes document rows whose base is gone, and never a live one", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const live = await svc.attachFile(store.toString(), caller(owner), "tok", {
				file_id: (
					await svc.storeUpload(
						{ name: "r.txt", bytes: Buffer.from("row without a base"), mime: "text/plain" },
						owner
					)
				).id,
			});
			// A row pointing at no store: a document that arrived during its
			// base's delete. Nothing serves it, but nothing looked for it either.
			const orphanedId = new ObjectId(live.id);
			const updated = await collections.knowledgeDocuments.findOneAndUpdate(
				{ _id: orphanedId },
				{ $set: { storeId: new ObjectId() } },
				{ returnDocument: "after" }
			);
			expect(updated).not.toBeNull();
			const counts = await sweep.sweepKnowledgeOrphans();
			expect(counts.orphanDocuments).toBe(1);
			expect(await collections.knowledgeDocuments.countDocuments({ _id: orphanedId })).toBe(0);
			expect(await chunksOfDocs([orphanedId])).toBe(0);
			expect(await collections.knowledgeDocuments.countDocuments({ storeId: store })).toBe(0);
			// The live base itself is untouched.
			expect(await collections.vectorStores.countDocuments({ _id: store })).toBe(1);
		});
	});

	// -- shared project memory (L2) and its failures (L9) --------------------------

	describe("a shared project's memory (L2, L9)", () => {
		async function setup() {
			const ownerId = new ObjectId();
			const memberId = new ObjectId();
			const now = new Date();
			const project = {
				_id: new ObjectId(),
				userId: ownerId,
				name: "Shared",
				description: "",
				instructions: "",
				knowledgeBaseIds: [],
				indexPastChats: true,
				retrievalLimit: 6,
				shares: [{ kind: "user", email: "member@example.org", createdAt: now }],
				createdAt: now,
				updatedAt: now,
			};
			await collections.projects.insertOne(project as never);
			const memberLocals = {
				user: { _id: memberId, email: "member@example.org" },
				token: "member-token",
			} as unknown as App.Locals;
			const ownerLocals = {
				user: { _id: ownerId, email: "owner@example.org" },
				token: "owner-token",
			} as unknown as App.Locals;
			return { ownerId, memberId, project, memberLocals, ownerLocals };
		}
		const convOf = (id: ObjectId, userId: ObjectId, projectId: ObjectId) =>
			({ _id: id, userId, projectId, title: "Budget talk" }) as never;
		const talk = [
			{ from: "user", content: "What is the plan for the quarterly budget review?" },
			{ from: "assistant", content: "The plan is to review the quarterly budget in March." },
		] as never;
		// Indexing runs after a turn, so the conversation row always exists —
		// and the delete-during-index guard (H1) removes the transcript when
		// it does not. Every indexing below therefore inserts its row first.
		const insertConv = (id: ObjectId, userId: ObjectId, projectId: ObjectId) =>
			collections.conversations.insertOne({
				_id: id,
				userId,
				projectId,
				title: "Budget talk",
				model: "m",
				messages: talk,
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);

		it("indexes a member's conversation into a base the project's owner owns, retrievable by another member", async () => {
			const { indexConversation, projectContext } = await import("#lib/server/projects.ts");
			const { ownerId, memberId, project, memberLocals, ownerLocals } = await setup();
			const conv = new ObjectId();
			await insertConv(conv, memberId, project._id);
			await indexConversation({
				project: project as never,
				conversation: convOf(conv, memberId, project._id),
				token: "member-token",
				locals: memberLocals,
			});
			const stored = need(await collections.projects.findOne({ _id: project._id }));
			expect(stored.memoryBaseId).toBeDefined();
			const base = need(
				await collections.vectorStores.findOne({ _id: new ObjectId(stored.memoryBaseId) })
			);
			expect(base.ownerId).toStrictEqual(ownerId);
			expect(base.shares).toEqual([]);
			expect(await docFor(base._id, conv)).not.toBeNull();

			// The owner reads what the member said; the member reads it too.
			// Through the tool's search (ADR 0139): the prompt no longer carries transcripts.
			const { searchPastChats, asOwner } = await import("#lib/server/projects.ts");
			for (const [locals, userId] of [
				[ownerLocals, ownerId],
				[memberLocals, memberId],
			] as const) {
				const hits = await searchPastChats({
					project: stored,
					caller: await asOwner(userId),
					token: locals.token as string,
					query: "quarterly budget review",
					limit: 5,
				});
				expect(hits.map((hit) => hit.text).join("\n")).toContain("quarterly budget");
				const context = await projectContext({
					project: stored,
					question: "quarterly budget review",
					token: locals.token,
					locals,
				});
				expect(context ?? "").not.toContain("quarterly budget");
			}
		});

		it("replaces a legacy member-owned base with one the project's owner owns, and stops writing to it", async () => {
			const { indexConversation } = await import("#lib/server/projects.ts");
			const { ownerId, memberId, project, memberLocals } = await setup();
			// Made before the base belonged to the project: the first speaker owns it.
			const legacy = await makeStore(memberId);
			await collections.projects.updateOne(
				{ _id: project._id },
				{ $set: { memoryBaseId: legacy.toString() } }
			);
			const stored = need(await collections.projects.findOne({ _id: project._id }));
			const conv = new ObjectId();
			await insertConv(conv, memberId, project._id);
			await indexConversation({
				project: stored,
				conversation: convOf(conv, memberId, project._id),
				token: "t",
				locals: memberLocals,
			});
			const after = need(await collections.projects.findOne({ _id: project._id }));
			expect(after.memoryBaseId).not.toBe(legacy.toString());
			const fresh = need(
				await collections.vectorStores.findOne({ _id: new ObjectId(after.memoryBaseId) })
			);
			expect(fresh.ownerId).toStrictEqual(ownerId);
			expect(await docFor(fresh._id, conv)).not.toBeNull();
			expect(await collections.knowledgeDocuments.countDocuments({ storeId: legacy })).toBe(0);
			expect(await chunksOfStores([legacy])).toBe(0);
		});

		it("creates one base when two members finish a first turn together", async () => {
			const { indexConversation } = await import("#lib/server/projects.ts");
			const { memberId, project, memberLocals, ownerLocals, ownerId } = await setup();
			const convA = new ObjectId();
			const convB = new ObjectId();
			await insertConv(convA, memberId, project._id);
			await insertConv(convB, ownerId, project._id);
			await Promise.all([
				indexConversation({
					project: project as never,
					conversation: convOf(convA, memberId, project._id),
					token: "t",
					locals: memberLocals,
				}),
				indexConversation({
					project: project as never,
					conversation: convOf(convB, ownerId, project._id),
					token: "t",
					locals: ownerLocals,
				}),
			]);
			const stored = need(await collections.projects.findOne({ _id: project._id }));
			const bases = await collections.vectorStores.find({}).toArray();
			expect(bases.map((b) => b._id.toString())).toEqual([stored.memoryBaseId]);
		});

		it("puts a failed write on the base's document list (L9)", async () => {
			const { indexConversation } = await import("#lib/server/projects.ts");
			const { memberId, project, memberLocals } = await setup();
			const first = new ObjectId();
			await insertConv(first, memberId, project._id);
			await indexConversation({
				project: project as never,
				conversation: convOf(first, memberId, project._id),
				token: "t",
				locals: memberLocals,
			});
			const stored = need(await collections.projects.findOne({ _id: project._id }));
			// The base itself holds its embedding model (chosen when it was made), so a base that loses
			// it cannot index the next turn; the deployment's default no longer matters here.
			await collections.vectorStores.updateOne(
				{ _id: new ObjectId(stored.memoryBaseId) },
				{ $unset: { embeddingModel: "" } }
			);
			const conv = new ObjectId();
			await insertConv(conv, memberId, project._id);
			const gone = new ObjectId();
			for (const id of [conv, gone]) {
				await indexConversation({
					project: stored,
					conversation: convOf(id, memberId, project._id),
					token: "t",
					locals: memberLocals,
				});
			}
			// A conversation deleted mid-index gets no row, let alone one with its title.
			expect(await docFor(new ObjectId(stored.memoryBaseId), gone)).toBeNull();
			const row = await docFor(new ObjectId(stored.memoryBaseId), conv);
			expect(row?.status).toBe("failed");
			expect(row?.error).toMatch(/search model/);
		});
	});

	// -- L1 -----------------------------------------------------------------------

	describe("deleting a project (L1)", () => {
		async function projectWithMemory() {
			const { indexConversation } = await import("#lib/server/projects.ts");
			const ownerId = new ObjectId();
			const now = new Date();
			const project = {
				_id: new ObjectId(),
				userId: ownerId,
				name: "Doomed",
				description: "",
				instructions: "",
				knowledgeBaseIds: [],
				indexPastChats: true,
				retrievalLimit: 6,
				shares: [],
				createdAt: now,
				updatedAt: now,
			};
			await collections.projects.insertOne(project as never);
			const locals = {
				user: { _id: ownerId, email: "owner@example.org" },
			} as unknown as App.Locals;
			const conv = new ObjectId();
			await collections.conversations.insertOne({
				_id: conv,
				userId: ownerId,
				projectId: project._id,
				title: "t",
				model: "m",
				messages: [
					{ from: "user", content: "What is the plan for the quarterly budget review?" },
					{ from: "assistant", content: "The plan is to review the quarterly budget in March." },
				],
				createdAt: now,
				updatedAt: now,
			} as never);
			await indexConversation({
				project: project as never,
				conversation: {
					_id: conv,
					userId: ownerId,
					projectId: project._id,
					title: "t",
				} as never,
				token: "t",
				locals,
			});
			const stored = need(await collections.projects.findOne({ _id: project._id }));
			return { project, locals, baseId: new ObjectId(stored.memoryBaseId) };
		}

		it("always drops the memory base, chunks and all, with or without the old ?memory=delete", async () => {
			const { DELETE } = await import("../../../routes/api/v2/projects/[id]/+server");
			for (const query of ["", "?memory=delete"]) {
				const { project, locals, baseId } = await projectWithMemory();
				await DELETE({
					locals,
					params: { id: project._id.toString() },
					url: new URL(`http://localhost/${query}`),
				} as never);
				expect(await collections.projects.countDocuments({ _id: project._id })).toBe(0);
				expect(await collections.vectorStores.countDocuments({ _id: baseId })).toBe(0);
				expect(await chunksOfStores([baseId])).toBe(0);
			}
		});
	});

	// -- memory lifecycle holes (H1, H2, H3) -------------------------------------

	describe("memory lifecycle holes (H1, H2, H3)", () => {
		async function projectWithOwner(name = "Holes") {
			const ownerId = new ObjectId();
			const now = new Date();
			const project = {
				_id: new ObjectId(),
				userId: ownerId,
				name,
				description: "",
				instructions: "",
				knowledgeBaseIds: [],
				indexPastChats: true,
				retrievalLimit: 6,
				shares: [],
				createdAt: now,
				updatedAt: now,
			};
			await collections.projects.insertOne(project as never);
			const locals = {
				user: { _id: ownerId, email: "owner@example.org" },
				token: "t",
			} as unknown as App.Locals;
			return { project, ownerId, locals };
		}

		const talkAbout = (seed: string) =>
			[
				{ from: "user", content: `What is the plan for ${seed}?` },
				{ from: "assistant", content: `The plan for ${seed} is to review it in March.` },
			] as never;

		it("H1: a conversation deleted mid-index leaves no chunks or row", async () => {
			const { indexConversation } = await import("#lib/server/projects.ts");
			const { project, ownerId, locals } = await projectWithOwner("H1");
			const conv = new ObjectId();
			const now = new Date();
			await collections.conversations.insertOne({
				_id: conv,
				userId: ownerId,
				projectId: project._id,
				title: "doomed",
				model: "m",
				messages: talkAbout("the mid-index deletion race"),
				createdAt: now,
				updatedAt: now,
			} as never);
			// The route deletes the row before calling deleteDerived; land the
			// delete after the transcript was read but before its chunks land.
			embedMock.mockImplementationOnce(async (_t: string, _m: string, texts: string[]) => {
				await collections.conversations.deleteOne({ _id: conv });
				return texts.map(vectorFor);
			});
			await indexConversation({
				project: project as never,
				conversation: {
					_id: conv,
					userId: ownerId,
					projectId: project._id,
					title: "doomed",
				} as never,
				token: "t",
				locals,
			});
			const stored = need(await collections.projects.findOne({ _id: project._id }));
			const baseId = new ObjectId(stored.memoryBaseId);
			expect(await docFor(baseId, conv)).toBeNull();
			expect(await chunksOfStores([baseId])).toBe(0);
		});

		it("H2: search excludes passages whose document row is gone", async () => {
			const owner = new ObjectId();
			const store = await makeStore(owner);
			const query = "quarterly budget review";
			await svc.addText(store.toString(), caller(owner), "tok", {
				text: `${query}: ` + "A sentence about the quarterly plan and its risks. ".repeat(12),
				title: "chat",
				source_ref: derived.conversationSourceRef(new ObjectId()),
			});
			// An orphan carrying the query's own vector: it outranks everything live.
			await pg.query(
				`INSERT INTO knowledge_chunks (store_id, document_id, ordinal, text, embedding, dimensions)
				 VALUES ($1, $2, 0, 'orphan passage', $3::vector, 384)`,
				[svcToUuid(store), svcToUuid(new ObjectId()), `[${vectorFor(query).join(",")}]`]
			);
			const found = await svc.search(store.toString(), caller(owner), "tok", {
				query,
				max_num_results: 1,
			});
			expect(found.data).toHaveLength(1);
			expect(found.data[0].text).not.toContain("orphan passage");
			expect(found.data[0].text).toContain("quarterly budget");
		});

		it("H3: deleting a message clears the transcript from memory", async () => {
			const { indexConversation } = await import("#lib/server/projects.ts");
			const { DELETE } =
				await import("../../../routes/api/v2/conversations/[id]/message/[messageId]/+server");
			const { project, ownerId, locals } = await projectWithOwner("H3");
			const conv = new ObjectId();
			const seed = "the redactable zebra budget";
			const messages = [
				{
					id: "m1",
					from: "user",
					content: `What is the plan for ${seed}?`,
					ancestors: [],
					children: ["m2"],
				},
				{
					id: "m2",
					from: "assistant",
					content: `The plan for ${seed} is to review it in March.`,
					ancestors: ["m1"],
					children: [],
				},
			] as never;
			const now = new Date();
			await collections.conversations.insertOne({
				_id: conv,
				userId: ownerId,
				projectId: project._id,
				title: "redactable",
				model: "m",
				messages,
				createdAt: now,
				updatedAt: now,
			} as never);
			await indexConversation({
				project: project as never,
				conversation: {
					_id: conv,
					userId: ownerId,
					projectId: project._id,
					title: "redactable",
				} as never,
				token: "t",
				locals,
			});
			const stored = need(await collections.projects.findOne({ _id: project._id }));
			const baseId = new ObjectId(stored.memoryBaseId);
			const before = await svc.search(baseId.toString(), caller(ownerId), "tok", { query: seed });
			expect(before.data.some((hit) => hit.text.includes(seed))).toBe(true);

			await DELETE({ locals, params: { id: conv.toString(), messageId: "m2" } } as never);

			const after = await svc.search(baseId.toString(), caller(ownerId), "tok", { query: seed });
			expect(after.data.some((hit) => hit.text.includes(seed))).toBe(false);
			expect(await docFor(baseId, conv)).toBeNull();
		});

		it("H4: a message deleted while the transcript is indexed does not stay in memory", async () => {
			const { indexConversation } = await import("#lib/server/projects.ts");
			const { DELETE } =
				await import("../../../routes/api/v2/conversations/[id]/message/[messageId]/+server");
			const { project, ownerId, locals } = await projectWithOwner("H4");
			const conv = new ObjectId();
			const now = new Date();
			const message = (id: string, from: string, content: string, ancestors: string[]) => ({
				id,
				from,
				content,
				ancestors,
				children: [],
			});
			await collections.conversations.insertOne({
				_id: conv,
				userId: ownerId,
				projectId: project._id,
				rootMessageId: "m1",
				title: "redactable",
				model: "m",
				messages: [
					message("m1", "user", "What is the plan for the quarterly budget review?", []),
					message("m2", "assistant", "It is to review the quarterly budget in March.", ["m1"]),
					message("m3", "user", "And the zebra password is stripes.", ["m1", "m2"]),
				],
				createdAt: now,
				updatedAt: now,
			} as never);
			// Delete lands after the transcript was read and before its chunks do.
			embedMock.mockImplementationOnce(async (_t: string, _m: string, texts: string[]) => {
				await DELETE({ locals, params: { id: conv.toString(), messageId: "m3" } } as never);
				return texts.map(vectorFor);
			});
			await indexConversation({
				project: project as never,
				conversation: { _id: conv, title: "redactable" } as never,
				token: "t",
				locals,
			});
			const stored = need(await collections.projects.findOne({ _id: project._id }));
			const baseId = new ObjectId(stored.memoryBaseId);
			const rows = await pg.query("SELECT text FROM knowledge_chunks WHERE store_id = $1", [
				svcToUuid(baseId),
			]);
			const text = rows.rows.map((row) => row.text).join("\n");
			expect(text).toContain("quarterly budget");
			expect(text).not.toContain("zebra");
			expect((await docFor(baseId, conv))?.status).toBe("ready");
		});

		const line = (id: string, from: string, content: string, ancestors: string[] = []) => ({
			id,
			from,
			content,
			ancestors,
			children: [],
		});
		const budget = () => [
			line("m1", "user", "What is the plan for the quarterly budget review?"),
			line("m2", "assistant", "It is to review the quarterly budget in March.", ["m1"]),
		];
		async function chatIn(
			project: { _id: ObjectId },
			ownerId: ObjectId,
			messages: ReturnType<typeof line>[] = budget()
		) {
			const _id = new ObjectId();
			const now = new Date();
			await collections.conversations.insertOne({
				_id,
				userId: ownerId,
				projectId: project._id,
				rootMessageId: "m1",
				title: "Secret title",
				model: "m",
				messages,
				createdAt: now,
				updatedAt: now,
			} as never);
			return _id;
		}
		/** Index into the project as it is stored now; a first one is made a space. */
		async function index(id: ObjectId, projectId: ObjectId, locals: App.Locals) {
			const { indexConversation } = await import("#lib/server/projects.ts");
			await indexConversation({
				project: need(await collections.projects.findOne({ _id: projectId })),
				conversation: { _id: id, title: "Secret title" } as never,
				token: "t",
				locals,
			});
		}
		const spaceOf = async (projectId: ObjectId) =>
			new ObjectId(need(await collections.projects.findOne({ _id: projectId })).memoryBaseId);
		/** Runs `hook` between a transcript being read and its chunks landing. */
		const midIndex = (hook: () => Promise<unknown>) =>
			embedMock.mockImplementationOnce(async (_t: string, _m: string, texts: string[]) => {
				await hook();
				return texts.map(vectorFor);
			});
		const ready = async (projectId: ObjectId, id: ObjectId) => {
			const doc = need(await docFor(await spaceOf(projectId), id));
			expect(doc.status).toBe("ready");
			return doc.text;
		};

		it("a chat taken out of its project while being indexed leaves nothing there", async () => {
			const { detachConversation } = await import("#lib/server/conversationProject.ts");
			const { project, ownerId, locals } = await projectWithOwner("Out");
			const id = await chatIn(project, ownerId);
			midIndex(() => detachConversation(id));
			await index(id, project._id, locals);
			expect(await docFor(await spaceOf(project._id), id)).toBeNull();
		});

		it("a chat moved to another project keeps only that project's transcript", async () => {
			const { detachConversation } = await import("#lib/server/conversationProject.ts");
			const p = await projectWithOwner("P");
			const q = await projectWithOwner("Q");
			await collections.projects.updateOne({ _id: q.project._id }, { $set: { userId: p.ownerId } });
			const id = await chatIn(p.project, p.ownerId);
			const move = async () => {
				await detachConversation(id);
				await collections.conversations.updateOne(
					{ _id: id },
					{ $set: { projectId: q.project._id } }
				);
				await index(id, q.project._id, p.locals);
			};
			midIndex(move);
			await index(id, p.project._id, p.locals);
			expect(await docFor(await spaceOf(p.project._id), id)).toBeNull();
			expect(await ready(q.project._id, id)).toContain("quarterly budget");

			// And a turn end that still holds the old project.
			await index(id, p.project._id, p.locals);
			expect(await docFor(await spaceOf(p.project._id), id)).toBeNull();
			expect(await ready(q.project._id, id)).toContain("quarterly budget");
		});

		it("a project deleted while a chat is indexed gets no row for it", async () => {
			const { DELETE } = await import("../../../routes/api/v2/projects/[id]/+server");
			const { project, ownerId, locals } = await projectWithOwner("Doomed");
			const id = await chatIn(project, ownerId);
			await index(id, project._id, locals);
			const space = await spaceOf(project._id);
			await collections.conversations.updateOne({ _id: id }, {
				$push: { messages: line("m3", "user", "And the next one?", ["m1", "m2"]) },
			} as never);
			const stale = need(await collections.projects.findOne({ _id: project._id }));
			midIndex(() =>
				Promise.resolve(
					DELETE({
						locals,
						params: { id: project._id.toString() },
						url: new URL("http://localhost/x?keepChats=1"),
					} as never)
				)
			);
			const { indexConversation } = await import("#lib/server/projects.ts");
			await indexConversation({
				project: stale,
				conversation: { _id: id, title: "Secret title" } as never,
				token: "t",
				locals,
			});
			expect(await collections.knowledgeDocuments.countDocuments({ storeId: space })).toBe(0);
			// Nor is a space made for a project that is gone.
			const stores = await collections.vectorStores.countDocuments({});
			await indexConversation({
				project: { ...stale, memoryBaseId: undefined },
				conversation: { _id: id } as never,
				token: "t",
				locals,
			});
			expect(await collections.vectorStores.countDocuments({})).toBe(stores);
		});

		it("deleting a message with no text keeps the memory", async () => {
			const { DELETE } =
				await import("../../../routes/api/v2/conversations/[id]/message/[messageId]/+server");
			const { deleteMessageSubtree } = await import("#lib/server/conversation/messageStore.ts");
			const { project, ownerId, locals } = await projectWithOwner("Empty");
			const id = await chatIn(project, ownerId, [
				...budget(),
				line("m3", "assistant", "", ["m1"]),
				line("m4", "user", "", ["m1"]),
			]);
			// While it is being indexed, and afterwards through the route.
			midIndex(() => deleteMessageSubtree(id, "m4"));
			await index(id, project._id, locals);
			expect(await ready(project._id, id)).toContain("quarterly budget");
			await DELETE({ locals, params: { id: id.toString(), messageId: "m3" } } as never);
			expect(await ready(project._id, id)).toContain("quarterly budget");
		});

		it("deleting an answer still being written keeps the rest of the chat in memory", async () => {
			const { DELETE } =
				await import("../../../routes/api/v2/conversations/[id]/message/[messageId]/+server");
			const { project, ownerId, locals } = await projectWithOwner("Streaming");
			const id = await chatIn(project, ownerId, [
				...budget(),
				line("m3", "assistant", "Half of the zebra answ", ["m1"]),
			]);
			await collections.generations.insertOne({
				_id: new ObjectId(),
				conversationId: id,
				messageId: "m3",
				status: "running",
			} as never);
			midIndex(async () =>
				DELETE({ locals, params: { id: id.toString(), messageId: "m3" } } as never)
			);
			await index(id, project._id, locals);
			const text = await ready(project._id, id);
			expect(text).toContain("quarterly budget");
			expect(text).not.toContain("zebra");
		});

		it("writes what is left after a delete, also when the attempts are used up", async () => {
			const { deleteMessageSubtree } = await import("#lib/server/conversation/messageStore.ts");
			const { project, ownerId, locals } = await projectWithOwner("Busy");
			const id = await chatIn(project, ownerId, [
				...budget(),
				line("m3", "user", "And the zebra password is stripes.", ["m1", "m2"]),
			]);
			const grow = (n: number) => () =>
				collections.conversations.updateOne({ _id: id }, {
					$push: { messages: line(`n${n}`, "user", `Another question ${n}?`, ["m1"]) },
				} as never);
			midIndex(grow(1));
			midIndex(grow(2));
			midIndex(() => deleteMessageSubtree(id, "m3"));
			await index(id, project._id, locals);
			const text = await ready(project._id, id);
			expect(text).toContain("Another question 2");
			expect(text).not.toContain("zebra");
		});
	});
});
