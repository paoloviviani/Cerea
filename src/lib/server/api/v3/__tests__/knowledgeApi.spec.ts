/**
 * `/api/v3/knowledge-bases` through the real hook, with a real MongoDB and blob store. The gateway,
 * the document reader, the embedder and Postgres are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";

const state = vi.hoisted(() => ({
	on: true,
	groups: [] as string[],
	rows: [] as Record<string, unknown>[],
	tokens: [] as string[],
}));

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/knowledgeEnabled.ts", () => ({ knowledgeEnabled: () => state.on }));
vi.mock("#lib/server/gatewayFetch.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewayFetch.ts")>()),
	gatewayFetch: async (url: string, init?: { headers?: Record<string, string> }) => {
		state.tokens.push(init?.headers?.authorization ?? "");
		return url.endsWith("/me")
			? Response.json({ id: "u", is_admin: true, groups: state.groups })
			: new Response("", { status: 404 });
	},
}));
vi.mock("#lib/server/gatewayServer.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewayServer.ts")>()),
	gateway: {
		get: async (token: string) => {
			state.tokens.push(token);
			return {
				data: [
					{ id: "org/embed", kind: "embedding" },
					{ id: "org/reader", kind: "ocr" },
				],
			};
		},
	},
}));
vi.mock("#lib/server/files/extractDocument.ts", async (original) => ({
	...(await original<typeof import("#lib/server/files/extractDocument.ts")>()),
	resolveExtractorModel: async () => "org/reader",
}));
vi.mock("#lib/server/knowledge/embed.ts", () => ({
	embed: async (_token: string, _model: string, texts: string[]) =>
		texts.map(() => Array.from({ length: 768 }, () => 0.1)),
}));
vi.mock("#lib/server/knowledge/db.ts", async (original) => ({
	...(await original<typeof import("#lib/server/knowledge/db.ts")>()),
	ensureSchema: async () => {},
	withClient: async (work: (client: unknown) => unknown) =>
		work({ query: async () => ({ rows: state.rows }) }),
}));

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
const service = await import("#lib/server/knowledge/service.ts");
const { toUuid } = await import("#lib/server/knowledge/db.ts");
const { KNOWLEDGE_REFUSED_MESSAGE, KNOWLEDGE_UTF16_MESSAGE } =
	await import("#lib/server/files/knowledgeRefusals.ts");
const { appendToUpload, createUpload } = await import("#lib/server/uploads/userUploads.ts");

const routes = "../../../../../routes/api/v3/knowledge-bases";
const status = await import(`${routes}/status/+server.ts`);
const list = await import(`${routes}/+server.ts`);
const one = await import(`${routes}/[id]/+server.ts`);
const documents = await import(`${routes}/[id]/documents/+server.ts`);
const notes = await import(`${routes}/[id]/documents/text/+server.ts`);
const oneDocument = await import(`${routes}/[id]/documents/[documentId]/+server.ts`);
const retry = await import(`${routes}/[id]/documents/[documentId]/retry/+server.ts`);
const reread = await import(`${routes}/[id]/documents/[documentId]/reread/+server.ts`);
const textOf = await import(`${routes}/[id]/documents/[documentId]/text/+server.ts`);
const content = await import(`${routes}/[id]/documents/[documentId]/content/+server.ts`);
const search = await import(`${routes}/[id]/search/+server.ts`);
const reindex = await import(`${routes}/[id]/reindex/+server.ts`);
const shares = await import(`${routes}/[id]/shares/+server.ts`);

type Caller = Awaited<ReturnType<typeof testCaller>>;
const TOKEN = { token: "gateway-token" };
const ROOT = "/api/v3/knowledge-bases";

let owner: Caller;
let other: Caller;

beforeEach(async () => {
	state.on = true;
	state.groups = [];
	state.rows = [];
	state.tokens = [];
	await service.writeConfig({ embeddingModel: "org/embed" });
	owner = await testCaller();
	other = await testCaller();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all([
		collections.vectorStores.deleteMany({}),
		collections.knowledgeDocuments.deleteMany({}),
		collections.knowledgeConfig.deleteMany({}),
		collections.transferTickets.deleteMany({}),
		collections.transferChunks.deleteMany({}),
	]);
	await cleanupTestData();
});

/** A request with the gateway token the hook would have found for this sign-in. */
async function ask(
	who: Caller["app"],
	handler: RequestHandler,
	path: string,
	options: {
		method?: string;
		params?: Record<string, string>;
		body?: unknown;
		locals?: Partial<App.Locals>;
	} = {}
) {
	const res = await who(handler, path, { locals: TOKEN, ...options });
	const json = res.headers.get("content-type")?.includes("json");
	const body = json ? await res.json() : undefined;
	return { status: res.status, body, res };
}

async function makeBase(who: Caller = owner, extra: object = {}) {
	const made = await ask(who.app, list.POST, ROOT, {
		method: "POST",
		body: { name: "Notes", ...extra },
	});
	expect(made.status).toBe(201);
	return made.body.id as string;
}
const at = (id: string, rest = "") => `${ROOT}/${id}${rest}`;

async function addNote(id: string, text = "The staging database is reset on Mondays.") {
	const added = await ask(owner.app, notes.POST, at(id, "/documents/text"), {
		method: "POST",
		params: { id },
		body: { text, title: "Ops" },
	});
	expect(added.status).toBe(201);
	const documentId = added.body.id as string;
	await vi.waitFor(async () =>
		expect(
			(await collections.knowledgeDocuments.findOne({ _id: new ObjectId(documentId) }))?.status
		).toBe("ready")
	);
	return documentId;
}

async function upload(who: Caller, name: string, text: string) {
	const bytes = Buffer.from(text);
	const { id } = await createUpload(who.user._id, {
		name,
		type: "text/plain",
		size: bytes.length,
		metadata: "",
		appSignInId: "a",
	});
	await appendToUpload(
		who.user._id,
		id,
		0,
		(async function* () {
			yield bytes;
		})(),
		bytes.length
	);
	return id;
}

describe("the gate", () => {
	it("refuses a signed-out caller", async () => {
		expect((await ask(owner.signedOut, list.GET, ROOT)).status).toBe(401);
	});

	it("is not there when knowledge is off", async () => {
		const id = await makeBase();
		state.on = false;
		for (const res of [
			await ask(owner.app, list.GET, ROOT),
			await ask(owner.web, status.GET, at("status")),
			await ask(owner.app, one.GET, at(id), { params: { id } }),
		]) {
			expect(res.status).toBe(404);
			expect(res.body.code).toBe("not_found");
		}
	});

	it("answers unavailable to a sign-in without a gateway token, and asks nothing", async () => {
		const res = await owner.app(list.GET, ROOT, { locals: { token: undefined } });
		expect(res.status).toBe(503);
		expect((await res.json()).code).toBe("unavailable");
		expect(state.tokens).toEqual([]);
	});

	it("answers a stranger 404 on every route of a base", async () => {
		const id = await makeBase();
		const documentId = await addNote(id);
		const params = { id };
		const both = { id, documentId };
		const doc = `/documents/${documentId}`;
		const calls = [
			ask(other.app, one.GET, at(id), { params }),
			ask(other.app, one.PATCH, at(id), { method: "PATCH", params, body: {} }),
			ask(other.app, one.DELETE, at(id), { method: "DELETE", params }),
			ask(other.app, documents.GET, at(id, "/documents"), { params }),
			ask(other.app, documents.POST, at(id, "/documents"), {
				method: "POST",
				params,
				body: { uploadId: await upload(other, "a.txt", "mine") },
			}),
			ask(other.app, notes.POST, at(id, "/documents/text"), {
				method: "POST",
				params,
				body: { text: "x" },
			}),
			ask(other.app, oneDocument.DELETE, at(id, doc), { method: "DELETE", params: both }),
			ask(other.app, retry.POST, at(id, `${doc}/retry`), { method: "POST", params: both }),
			ask(other.app, reread.POST, at(id, `${doc}/reread`), {
				method: "POST",
				params: both,
				body: {},
			}),
			ask(other.app, textOf.GET, at(id, `${doc}/text`), { params: both }),
			ask(other.app, content.GET, at(id, `${doc}/content`), { params: both }),
			ask(other.app, search.POST, at(id, "/search"), {
				method: "POST",
				params,
				body: { query: "database" },
			}),
			ask(other.app, reindex.POST, at(id, "/reindex"), { method: "POST", params, body: {} }),
			ask(other.app, shares.GET, at(id, "/shares"), { params }),
			ask(other.app, shares.POST, at(id, "/shares"), {
				method: "POST",
				params,
				body: { kind: "group", principal: "g" },
			}),
			ask(other.app, shares.DELETE, at(id, "/shares?kind=group&principal=g"), {
				method: "DELETE",
				params,
			}),
		];
		for (const res of await Promise.all(calls)) {
			expect(res.status).toBe(404);
			expect(res.body.code).toBe("not_found");
		}
		expect((await ask(other.app, list.GET, ROOT)).body.items).toEqual([]);
	});
});

describe("knowledge bases", () => {
	it("says whether they can be used and which search models there are", async () => {
		const res = await ask(owner.app, status.GET, at("status"));
		expect(res.body).toEqual({
			ready: true,
			detail: null,
			embeddingModelId: "org/embed",
			embeddingModelIds: ["org/embed"],
			maxDocumentBytes: service.MAX_UPLOAD_BYTES,
			defaultDocumentReaderId: "org/reader",
		});
	});

	it("creates, lists in pages, reads, changes the reader and removes", async () => {
		const first = await makeBase(owner, { name: "First", documentReaderId: "org/reader" });
		await makeBase(owner, { name: "Second" });
		const page = await ask(owner.app, list.GET, `${ROOT}?limit=1`);
		expect(page.body.items).toHaveLength(1);
		const next = await ask(owner.app, list.GET, `${ROOT}?limit=1&cursor=${page.body.nextCursor}`);
		expect(next.body.nextCursor).toBeNull();
		expect([page.body.items[0].name, next.body.items[0].name].sort()).toEqual(["First", "Second"]);

		const params = { id: first };
		const read = await ask(owner.web, one.GET, at(first), { params });
		expect(read.body).toMatchObject({
			name: "First",
			embeddingModelId: "org/embed",
			documentReaderId: "org/reader",
			owned: true,
			role: "owner",
			project: null,
			documentCounts: { total: 0 },
		});
		expect(read.body.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

		const same = await ask(owner.app, one.PATCH, at(first), { method: "PATCH", params, body: {} });
		expect(same.body.documentReaderId).toBe("org/reader");
		const cleared = await ask(owner.app, one.PATCH, at(first), {
			method: "PATCH",
			params,
			body: { documentReaderId: null },
		});
		expect(cleared.body.documentReaderId).toBeNull();
		const wrong = await ask(owner.app, one.PATCH, at(first), {
			method: "PATCH",
			params,
			body: { documentReaderId: "org/other" },
		});
		expect(wrong.status).toBe(400);

		const gone = await ask(owner.app, one.DELETE, at(first), { method: "DELETE", params });
		expect(gone.status).toBe(204);
		expect((await ask(owner.app, one.GET, at(first), { params })).status).toBe(404);
	});

	it("keeps a project's own space", async () => {
		const id = await makeBase();
		await collections.projects.insertOne({
			_id: new ObjectId(),
			userId: owner.user._id,
			name: "P",
			memoryBaseId: id,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const res = await ask(owner.app, one.DELETE, at(id), { method: "DELETE", params: { id } });
		expect(res.status).toBe(409);
		expect((await ask(owner.app, one.GET, at(id), { params: { id } })).body.project.name).toBe("P");
		await collections.projects.deleteMany({});
	});
});

describe("documents", () => {
	it("adds a note, lists it, reads its text, and removes it", async () => {
		const id = await makeBase();
		const documentId = await addNote(id);
		const both = { id, documentId };
		const listed = await ask(owner.app, documents.GET, at(id, "/documents"), { params: { id } });
		expect(listed.body.items[0]).toMatchObject({
			id: documentId,
			title: "Ops",
			status: "ready",
			hasFile: false,
			chunkCount: 1,
		});
		const text = await ask(owner.app, textOf.GET, at(id, `/documents/${documentId}/text`), {
			params: both,
		});
		expect(text.body.text).toContain("Mondays");
		const none = await ask(owner.app, content.GET, at(id, `/documents/${documentId}/content`), {
			params: both,
		});
		expect(none.status).toBe(404);
		const removed = await ask(owner.app, oneDocument.DELETE, at(id, `/documents/${documentId}`), {
			method: "DELETE",
			params: both,
		});
		expect(removed.status).toBe(204);
		const again = await ask(owner.app, oneDocument.DELETE, at(id, `/documents/${documentId}`), {
			method: "DELETE",
			params: both,
		});
		expect(again.status).toBe(404);
	});

	it("adds an upload once, and serves its file as an attachment", async () => {
		const start = vi.spyOn(service.ingestQueue, "start").mockImplementation(() => {});
		const id = await makeBase();
		const uploadId = await upload(owner, 'we"ird.txt', "<script>alert(1)</script>");
		const add = () =>
			ask(owner.app, documents.POST, at(id, "/documents"), {
				method: "POST",
				params: { id },
				body: { uploadId },
			});
		const added = await add();
		expect(added.status).toBe(201);
		expect(added.body).toMatchObject({ status: "pending", hasFile: true });
		expect((await add()).body.id).toBe(added.body.id);
		expect(await collections.knowledgeDocuments.countDocuments()).toBe(1);
		expect(start).toHaveBeenCalledTimes(1);

		const both = { id, documentId: added.body.id as string };
		const file = await ask(
			owner.app,
			content.GET,
			at(id, `/documents/${both.documentId}/content`),
			{
				params: both,
			}
		);
		expect(file.status).toBe(200);
		expect(file.res.headers.get("content-disposition")).toMatch(/^attachment;/);
		expect(file.res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await file.res.text()).toBe("<script>alert(1)</script>");
	});

	it("does not take another user's upload, and leaves a base alone for one", async () => {
		const id = await makeBase();
		const res = await ask(owner.app, documents.POST, at(id, "/documents"), {
			method: "POST",
			params: { id },
			body: { uploadId: await upload(other, "a.txt", "theirs") },
		});
		expect(res.status).toBe(404);
		expect(await collections.knowledgeDocuments.countDocuments()).toBe(0);
	});

	it("retries a failed document and reads a file again", async () => {
		const start = vi.spyOn(service.ingestQueue, "start").mockImplementation(() => {});
		const id = await makeBase();
		const documentId = await addNote(id);
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(documentId) },
			{ $set: { status: "failed", error: "No luck." } }
		);
		const both = { id, documentId };
		const retried = await ask(owner.app, retry.POST, at(id, `/documents/${documentId}/retry`), {
			method: "POST",
			params: both,
		});
		expect(retried.status).toBe(200);
		expect(retried.body.error).toBeNull();
		const note = await ask(owner.app, reread.POST, at(id, `/documents/${documentId}/reread`), {
			method: "POST",
			params: both,
			body: {},
		});
		expect(note.status).toBe(400);
		expect(start).not.toHaveBeenCalled();
	});

	it("searches, and reindexes for the owner", async () => {
		const id = await makeBase();
		const documentId = await addNote(id);
		state.rows = [
			{
				chunk_id: toUuid(new ObjectId().toString()),
				document_id: toUuid(documentId),
				ordinal: 0,
				text: "reset on Mondays",
				score: 0.9,
			},
		];
		const found = await ask(owner.app, search.POST, at(id, "/search"), {
			method: "POST",
			params: { id },
			body: { query: "database" },
		});
		expect(found.status).toBe(200);
		expect(found.body.items[0]).toMatchObject({ documentId, title: "Ops" });

		const again = await ask(owner.app, reindex.POST, at(id, "/reindex"), {
			method: "POST",
			params: { id },
			body: {},
		});
		expect(again.status).toBe(202);
		expect(again.body.id).toBe(id);
	});
});

describe("paging while removing", () => {
	/** Reads page by page, removing what each gave before asking for the next. */
	async function walk(
		handler: RequestHandler,
		path: string,
		params: Record<string, string>,
		remove: (item: Record<string, string>) => Promise<unknown>
	) {
		const read: Record<string, string>[] = [];
		for (let cursor = "", more = true; more;) {
			const page = await ask(owner.app, handler, `${path}?limit=2${cursor}`, { params });
			expect(page.status).toBe(200);
			for (const item of page.body.items) {
				read.push(item);
				await remove(item);
			}
			more = page.body.nextCursor !== null;
			cursor = `&cursor=${page.body.nextCursor}`;
		}
		return read;
	}

	it("skips no knowledge base", async () => {
		for (const name of ["a", "b", "c"]) await makeBase(owner, { name });
		const read = await walk(list.GET, ROOT, {}, (item) =>
			ask(owner.app, one.DELETE, at(item.id), { method: "DELETE", params: { id: item.id } })
		);
		expect(read.map((item) => item.name).sort()).toEqual(["a", "b", "c"]);
	});

	it("skips no document, and takes no other base's cursor", async () => {
		const id = await makeBase();
		const made = [await addNote(id, "one"), await addNote(id, "two"), await addNote(id, "three")];
		const params = { id };
		const first = await ask(owner.app, documents.GET, at(id, "/documents?limit=1"), { params });
		const elsewhere = await makeBase();
		const wrong = await ask(
			owner.app,
			documents.GET,
			at(elsewhere, `/documents?cursor=${first.body.nextCursor}`),
			{ params: { id: elsewhere } }
		);
		expect(wrong.body.code).toBe("invalid_cursor");
		const read = await walk(documents.GET, at(id, "/documents"), params, (item) =>
			ask(owner.app, oneDocument.DELETE, at(id, `/documents/${item.id}`), {
				method: "DELETE",
				params: { id, documentId: item.id },
			})
		);
		expect(read.map((item) => item.id).sort()).toEqual(made.sort());
	});

	it("skips no share", async () => {
		const id = await makeBase();
		const params = { id };
		for (const principal of ["g1", "g2", "g3"]) {
			await ask(owner.app, shares.POST, at(id, "/shares"), {
				method: "POST",
				params,
				body: { kind: "group", principal },
			});
		}
		const read = await walk(shares.GET, at(id, "/shares"), params, (item) =>
			ask(owner.app, shares.DELETE, at(id, `/shares?kind=group&principal=${item.principal}`), {
				method: "DELETE",
				params,
			})
		);
		expect(read.map((item) => item.principal)).toEqual(["g1", "g2", "g3"]);
	});
});

describe("what a failed document says", () => {
	it("tells the web interface the reason as stored, and an app Cerea's own words", async () => {
		const id = await makeBase();
		const documentId = await addNote(id);
		const reason = "upstream http://10.0.0.5:8000/v1/embeddings refused the connection";
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(documentId) },
			{ $set: { status: "failed", error: reason } }
		);
		const read = (who: Caller["app"]) =>
			ask(who, documents.GET, at(id, "/documents"), { params: { id } });
		expect((await read(owner.web)).body.items[0].error).toBe(reason);
		expect((await read(owner.app)).body.items[0].error).toBe(
			"This document could not be prepared for search. Try again, or ask an administrator."
		);
	});

	it("keeps a gateway's own words out of the answer", async () => {
		const id = await makeBase();
		const documentId = await addNote(id);
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(documentId) },
			{
				$set: {
					status: "failed",
					error: "upstream http://10.0.0.5:8000/v1/embeddings refused the connection",
				},
			}
		);
		const listed = await ask(owner.app, documents.GET, at(id, "/documents"), { params: { id } });
		expect(listed.body.items[0].error).toBe(
			"This document could not be prepared for search. Try again, or ask an administrator."
		);
	});
});

describe("an upload for a knowledge base", () => {
	async function sent(name: string, bytes: Buffer, type = "") {
		const { id } = await createUpload(owner.user._id, {
			name,
			type,
			size: bytes.length,
			metadata: "",
			purpose: "knowledge",
		});
		await appendToUpload(
			owner.user._id,
			id,
			0,
			(async function* () {
				yield bytes;
			})(),
			bytes.length
		);
		return id;
	}

	it("refuses what a base does not index, in the base's words", async () => {
		const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)]);
		await expect(sent("a.zip", zip)).rejects.toThrow(KNOWLEDGE_REFUSED_MESSAGE);
		const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello", "utf16le")]);
		await expect(sent("u.txt", utf16)).rejects.toThrow(KNOWLEDGE_UTF16_MESSAGE);
	});

	it("takes single-byte text of no declared type, and adds it", async () => {
		vi.spyOn(service.ingestQueue, "start").mockImplementation(() => {});
		const id = await makeBase();
		const uploadId = await sent("minutes", Buffer.from("Caf\xe9 notes of the week", "latin1"));
		const added = await ask(owner.web, documents.POST, at(id, "/documents"), {
			method: "POST",
			params: { id },
			body: { uploadId },
		});
		expect(added.status).toBe(201);
		expect(added.body.filename).toBe("minutes");
	});

	it("is refused over the document limit", async () => {
		await expect(
			createUpload(owner.user._id, {
				name: "big.txt",
				type: "text/plain",
				size: service.MAX_UPLOAD_BYTES + 1,
				metadata: "",
				purpose: "knowledge",
			})
		).rejects.toThrow("Files are limited to 20 MB.");
	});
});

describe("no search model", () => {
	it("answers unavailable to a note, a file, a retry and a reindex", async () => {
		vi.spyOn(service.ingestQueue, "start").mockImplementation(() => {});
		const id = await makeBase();
		const documentId = await addNote(id);
		await collections.knowledgeConfig.deleteMany({});
		await collections.vectorStores.updateMany({}, { $set: { embeddingModel: "" } });
		const params = { id };
		for (const res of [
			await ask(owner.app, notes.POST, at(id, "/documents/text"), {
				method: "POST",
				params,
				body: { text: "x" },
			}),
			await ask(owner.app, documents.POST, at(id, "/documents"), {
				method: "POST",
				params,
				body: { uploadId: await upload(owner, "a.txt", "mine") },
			}),
			await ask(owner.app, retry.POST, at(id, `/documents/${documentId}/retry`), {
				method: "POST",
				params: { id, documentId },
			}),
			await ask(owner.app, reindex.POST, at(id, "/reindex"), {
				method: "POST",
				params,
				body: {},
			}),
		]) {
			expect(res.status).toBe(503);
			expect(res.body.code).toBe("unavailable");
		}
		// The old forwarder's status for the same refusal.
		await expect(
			service.addText(id, await service.callerFrom({ user: owner.user } as never), "t", {
				text: "x",
			})
		).rejects.toMatchObject({ status: 400 });
	});
});

describe("calls made at once", () => {
	it("makes one document of one upload added twice", async () => {
		vi.spyOn(service.ingestQueue, "start").mockImplementation(() => {});
		for (let round = 0; round < 15; round++) {
			const id = await makeBase();
			const uploadId = await upload(owner, "a.txt", `round ${round}`);
			const add = () =>
				ask(owner.app, documents.POST, at(id, "/documents"), {
					method: "POST",
					params: { id },
					body: { uploadId },
				});
			const [first, second] = await Promise.all([add(), add()]);
			expect([first.status, second.status]).toEqual([201, 201]);
			expect(second.body.id).toBe(first.body.id);
			const rows = await collections.knowledgeDocuments
				.find({ storeId: new ObjectId(id) })
				.toArray();
			expect(rows).toHaveLength(1);
			// The one stored copy the row names, and no other.
			const copies = await collections.blobStore.find("files", {
				"metadata.owner": owner.user._id.toString(),
			});
			expect(copies).toHaveLength(round + 1);
			expect(copies.map((copy) => copy.id.toString())).toContain(rows[0].fileId?.toString());
		}
	});

	it("keeps a share removed while another is added", async () => {
		const id = await makeBase();
		const caller = await service.callerFrom({ user: owner.user } as never);
		for (let round = 0; round < 25; round++) {
			await service.addShare(id, caller, { principal_kind: "group", group_name: "old" });
			await Promise.all([
				service.addShare(id, caller, { principal_kind: "group", group_name: "$new" }),
				service.removeShare(id, caller, { kind: "group", principal: "old" }),
			]);
			const { data } = await service.listShares(id, caller);
			expect(data.map((share) => share.principal_id)).toEqual(["$new"]);
		}
	});
});

describe("sharing", () => {
	it("lets a member read and nothing more, until the share is removed", async () => {
		const id = await makeBase();
		const documentId = await addNote(id);
		const params = { id };
		await collections.users.updateOne(
			{ _id: other.user._id },
			{ $set: { email: "member@example.com" } }
		);
		const member = { ...TOKEN, user: { ...other.user, email: "member@example.com" } };
		const asMember = (handler: RequestHandler, path: string, options: object = {}) =>
			ask(other.app, handler, path, { params, locals: member, ...options });

		const nobody = await ask(owner.app, shares.POST, at(id, "/shares"), {
			method: "POST",
			params,
			body: { kind: "user", principal: "nobody@example.com" },
		});
		expect(nobody.status).toBe(404);
		const added = await ask(owner.app, shares.POST, at(id, "/shares"), {
			method: "POST",
			params,
			body: { kind: "user", principal: "member@example.com" },
		});
		expect(added.status).toBe(201);
		const listed = await ask(owner.app, shares.GET, at(id, "/shares"), { params });
		expect(listed.body.items).toEqual([
			{ kind: "user", principal: "member@example.com", role: "viewer" },
		]);

		expect((await asMember(one.GET, at(id))).body).toMatchObject({ role: "viewer", owned: false });
		expect((await asMember(documents.GET, at(id, "/documents"))).status).toBe(200);
		expect(
			(
				await asMember(textOf.GET, at(id, `/documents/${documentId}/text`), {
					params: { id, documentId },
				})
			).status
		).toBe(200);
		expect((await asMember(one.DELETE, at(id), { method: "DELETE" })).status).toBe(403);
		expect((await asMember(one.PATCH, at(id), { method: "PATCH", body: {} })).body.code).toBe(
			"forbidden"
		);
		expect(
			(
				await asMember(oneDocument.DELETE, at(id, `/documents/${documentId}`), {
					method: "DELETE",
					params: { id, documentId },
				})
			).status
		).toBe(403);
		expect(
			(
				await asMember(notes.POST, at(id, "/documents/text"), {
					method: "POST",
					body: { text: "x" },
				})
			).status
		).toBe(403);
		expect((await asMember(shares.GET, at(id, "/shares"))).status).toBe(404);

		const path = at(id, "/shares?kind=user&principal=member%40example.com");
		expect((await asMember(shares.DELETE, path, { method: "DELETE" })).status).toBe(403);
		expect((await ask(owner.app, shares.DELETE, path, { method: "DELETE", params })).status).toBe(
			204
		);
		expect((await ask(owner.app, shares.DELETE, path, { method: "DELETE", params })).status).toBe(
			404
		);
		expect((await asMember(one.GET, at(id))).status).toBe(404);
	});

	it("reaches a group's members, as the gateway lists them", async () => {
		const id = await makeBase();
		await ask(owner.app, shares.POST, at(id, "/shares"), {
			method: "POST",
			params: { id },
			body: { kind: "group", principal: "lab" },
		});
		expect((await ask(other.app, list.GET, ROOT)).body.items).toEqual([]);
		state.groups = ["lab"];
		expect((await ask(other.app, list.GET, ROOT)).body.items).toHaveLength(1);
	});
});
