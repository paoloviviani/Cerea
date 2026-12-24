/**
 * Saving, previewing and exporting a chat's files under /api/v3, with real MongoDB, blob store and
 * uploads. Only what needs a service (document reader, converters, renderer, editor server) is
 * stood in for.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
import type { Message, MessageFile } from "#lib/types/Message.ts";

const services = vi.hoisted(() => ({
	gotenberg: true,
	documents: true,
	diagrams: true,
	extract: vi.fn(),
}));
const ENV: Record<string, string> = {
	CHAT_EURO_OFFICE_URL: "https://office.test/ds",
	CHAT_EURO_OFFICE_JWT_SECRET: "v".repeat(48),
	CHAT_EURO_OFFICE_INTERNAL_URL: "http://ds.internal",
	CHAT_EURO_OFFICE_CALLBACK_URL: "http://chat:3000/chat",
};
// The editor server's settings come from a snapshot of the environment taken at import.
vi.mock("#lib/server/config.ts", async (original) => {
	const actual = await original<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		config: new Proxy(actual.config, {
			get: (target, key: string) =>
				key.startsWith("CHAT_EURO_OFFICE") ? process.env[key] : Reflect.get(target, key),
		}),
	};
});
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/files/extractDocument.ts", async (original) => ({
	...(await original<typeof import("#lib/server/files/extractDocument.ts")>()),
	extractDocument: services.extract,
}));
const hooks = vi.hoisted(() => ({
	/** Run once, while a PDF save is being checked. */
	duringPdfCheck: undefined as undefined | (() => Promise<unknown>),
	/** While set, a diagram waits for it. */
	diagramGate: undefined as undefined | Promise<void>,
}));
vi.mock("#lib/server/pdfEditor/inspect.ts", async (original) => {
	const actual = await original<typeof import("#lib/server/pdfEditor/inspect.ts")>();
	return {
		...actual,
		inspectPdf: async (bytes: Buffer) => {
			const run = hooks.duringPdfCheck;
			hooks.duringPdfCheck = undefined;
			await run?.();
			return actual.inspectPdf(bytes);
		},
	};
});
vi.mock("#lib/server/euroOffice/health.ts", async (original) => ({
	...(await original<typeof import("#lib/server/euroOffice/health.ts")>()),
	euroOfficeHealth: async () => ({ reachable: true }),
}));
vi.mock("#lib/server/office/gotenberg.ts", async (original) => ({
	...(await original<typeof import("#lib/server/office/gotenberg.ts")>()),
	isGotenbergEnabled: () => services.gotenberg,
	convertOfficeToPdf: vi.fn(async () => Buffer.from("%PDF-preview")),
	convertDeckHtmlToPdf: async () => Buffer.from("%PDF-deck"),
	convertHtmlToPdf: async () => Buffer.from("%PDF-document"),
}));
vi.mock("#lib/server/documents/client.ts", async (original) => ({
	...(await original<typeof import("#lib/server/documents/client.ts")>()),
	isDocumentsConfigured: () => services.documents,
	canCreateFormat: async () => services.documents,
	createDocument: async (input: { format: string }) => ({
		bytes: Buffer.from(`PK-${input.format}`),
		content_type: "application/octet-stream",
		notes: [],
	}),
}));
vi.mock("#lib/server/documents/mermaidRender.ts", async (original) => ({
	...(await original<typeof import("#lib/server/documents/mermaidRender.ts")>()),
	isDiagramRendererConfigured: () => services.diagrams,
	renderDiagramPictures: async ([source]: string[]) => {
		await hooks.diagramGate;
		return [
			source === "bad"
				? { ok: false, error: "Parse error" }
				: { ok: true, png: Buffer.from("png"), width: 1, height: 1, svg: "<svg/>" },
		];
	},
}));

/** The editor server's settings, as the environment holds them. */
function setOffice(on: boolean) {
	for (const [key, value] of Object.entries(ENV)) process.env[key] = on ? value : "";
}

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { createTestConversation, createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { saveGrant } = await import("#lib/server/schedules/grants.ts");
const { writeAttachment } = await import("#lib/server/files/uploadFile.ts");
const { storeDeliverable, withholdDeliverable } =
	await import("#lib/server/execution/deliverables.ts");
const { listConversationFiles } = await import("#lib/server/files/conversationFiles.ts");
const { createUpload, appendToUpload } = await import("#lib/server/uploads/userUploads.ts");
const { makeOffice } = await import("#lib/server/euroOffice/testOoxml.ts");
const { convertOfficeToPdf } = await import("#lib/server/office/gotenberg.ts");
const { plainPdf, signedPdf } = await import("#lib/server/pdfEditor/testPdfs.ts");
const { apiFeatures } = await import("#lib/server/api/v3/me.ts");
const { endAppSignIn } = await import("#lib/server/appSignIn/store.ts");
const { handleDocumentServerCallback } = await import("#lib/server/euroOffice/callback.ts");
const { signJwt } = await import("#lib/server/euroOffice/jwt.ts");
const fileRoute = (await import("../../../../../routes/euro-office/file/[token]/+server.ts")) as {
	GET: RequestHandler;
};

const routes = import.meta.glob<Record<string, RequestHandler>>(
	"../../../../../routes/api/v3/{conversations,slides,tables,diagrams}/**/+server.ts",
	{ eager: true }
);
const route = (path: string) => routes[`../../../../../routes/api/v3/${path}/+server.ts`];

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

async function makeUser() {
	const user = await createTestUser();
	await saveGrant(user.user._id, {
		access_token: "gateway-access",
		refresh_token: "idp-refresh",
		expires_at: Math.floor(Date.now() / 1000) + 3600,
		claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
	});
	const { accessToken } = await signIn(user.user._id);
	return { ...user, app: { authorization: `Bearer ${accessToken}` } };
}
type User = Awaited<ReturnType<typeof makeUser>>;

interface Options {
	params?: Record<string, string>;
	body?: unknown;
	query?: Record<string, string>;
	headers?: Record<string, string>;
}

/** Calls a route as the app of `user`, or signed out. */
function call(user: User | null, method: "GET" | "POST", path: string, options: Options = {}) {
	const { params = {}, body, query } = options;
	const routeId = `/api/v3/${path}`;
	const url = routeId.replace(/\[(\w+)\]/g, (_, key) => params[key]);
	return testRequest(route(path)[method], {
		path: query ? `${url}?${new URLSearchParams(query)}` : url,
		routeId: routeId as never,
		params,
		method,
		headers: {
			...(user?.app ?? {}),
			...(body === undefined ? {} : { "content-type": "application/json" }),
			...options.headers,
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

async function upload(user: User, name: string, bytes: string | Buffer, type = "text/plain") {
	const data = Buffer.from(bytes);
	const { id } = await createUpload(user.user._id, {
		name,
		type,
		size: data.byteLength,
		metadata: "",
		appSignInId: "app",
	});
	const body = new Blob([new Uint8Array(data)]).stream();
	await appendToUpload(user.user._id, id, 0, body, data.byteLength);
	return id;
}

function message(id: string, ancestors: string[], files: MessageFile[] = []): Message {
	return {
		id,
		from: files.length || id === "m1" ? "user" : "assistant",
		content: "",
		ancestors,
		children: [],
		createdAt: new Date(Date.now() - 60_000 + ancestors.length * 1000),
		files,
	};
}

/** A chat with one attached file and an answer after it. */
async function chat(name = "a.txt", bytes: string | Buffer = "one", type = "text/plain") {
	const user = await makeUser();
	const conv = await createTestConversation(user.locals);
	const stored = await writeAttachment(
		new File([new Uint8Array(Buffer.from(bytes))], name, { type }),
		conv._id.toString()
	);
	await collections.conversations.updateOne(
		{ _id: conv._id },
		{
			$set: {
				messages: [message("m1", [], [stored]), message("m2", ["m1"])],
				rootMessageId: "m1",
			},
		}
	);
	const [file] = await listConversationFiles(conv);
	const params = { id: conv._id.toString(), fileId: file.id };
	const base = file.versions[0];
	const save = async (
		content: string | Buffer,
		extra: Record<string, unknown> = {},
		as: User | null = user
	) => {
		const uploadId = (extra.uploadId as string) ?? (await upload(user, name, content, type));
		return call(as, "POST", "conversations/[id]/files/[fileId]/versions", {
			params,
			body: {
				uploadId,
				baseVersionId: base.id,
				baseContentKey: base.contentKey,
				leafId: "m2",
				requestId: crypto.randomUUID(),
				...extra,
			},
		});
	};
	const versions = async () => (await listConversationFiles(conv))[0].versions;
	return { user, conv, file, base, params, save, versions };
}

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64"
);

beforeEach(() => {
	setOffice(true);
	services.gotenberg = services.documents = services.diagrams = true;
	services.extract.mockReset();
	services.extract.mockResolvedValue({ ok: true, text: "read", pages: 1 });
});
afterEach(async () => {
	await collections.transferTickets.deleteMany({});
	await collections.transferChunks.deleteMany({});
	await collections.generations.deleteMany({});
	await collections.liveDocuments.deleteMany({});
	vi.restoreAllMocks();
	hooks.duringPdfCheck = hooks.diagramGate = undefined;
	await cleanupTestData();
});

describe("a new version of a file", () => {
	it("is stored as the newest, names its base and is listed on the answer", async () => {
		const { conv, base, save, versions } = await chat();

		const res = await save("two");
		expect(res.status).toBe(200);
		const body = await res.json();

		expect(body).toMatchObject({ unchanged: false, supersededVersionId: null });
		expect(body.version).toMatchObject({
			author: "user",
			current: true,
			contentKey: sha256("two"),
			type: "text/plain",
			messageId: "m2",
			basedOn: { versionId: base.id },
		});
		expect(body.record).toMatchObject({
			messageId: "m2",
			files: [{ name: "a.txt", contentKey: sha256("two") }],
		});
		expect(await versions()).toHaveLength(2);
		expect(await collections.codeRunFiles.countDocuments({ conversationId: conv._id })).toBe(1);
	});

	it("answers a repeat as the first time, also once the upload was used", async () => {
		const { user, save, versions } = await chat();
		const uploadId = await upload(user, "a.txt", "two");
		const requestId = crypto.randomUUID();

		const first = await (await save("two", { uploadId, requestId })).json();
		const again = await (await save("two", { uploadId, requestId })).json();
		await collections.transferTickets.deleteMany({});
		const later = await (await save("two", { uploadId, requestId })).json();

		expect(again).toEqual(first);
		expect(later).toEqual(first);
		expect(await versions()).toHaveLength(2);
	});

	it("refuses the same id for other bytes", async () => {
		const { save } = await chat();
		const requestId = crypto.randomUUID();
		await save("two", { requestId });

		const res = await save("three", { requestId });

		expect((await res.json()).code).toBe("id_in_use");
	});

	it("keeps both of two writers, the second naming what it did not see", async () => {
		const { save, versions } = await chat();

		const answers = await Promise.all([save("two"), save("three")]);
		const bodies = await Promise.all(answers.map((r) => r.json()));

		expect(answers.map((r) => r.status)).toEqual([200, 200]);
		const all = await versions();
		expect(all.map((v) => v.contentKey).sort()).toEqual(
			[sha256("one"), sha256("two"), sha256("three")].sort()
		);
		const late = bodies.find((b) => b.supersededVersionId);
		const early = bodies.find((b) => !b.supersededVersionId);
		expect(late.supersededVersionId).toBe(early.version.id);
		expect(all.find((v) => v.current)?.id).toBe(late.version.id);
	});

	it("saves nothing for the bytes it started from", async () => {
		const { base, save, versions } = await chat();

		const body = await (await save("one")).json();

		expect(body).toMatchObject({ unchanged: true, version: { id: base.id } });
		expect(await versions()).toHaveLength(1);
	});

	it("is locked while a reply runs, and keeps the upload for later", async () => {
		const { user, conv, save, versions } = await chat();
		await collections.generations.insertOne({
			_id: new ObjectId(),
			conversationId: conv._id,
			status: "running",
			lastHeartbeatAt: new Date(),
		} as never);
		const uploadId = await upload(user, "a.txt", "two");

		const res = await save("two", { uploadId });
		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe("file_locked");
		expect(await versions()).toHaveLength(1);

		await collections.generations.deleteMany({});
		expect((await save("two", { uploadId })).status).toBe(200);
	});

	it("is locked while a turn holds the file in the Office editor", async () => {
		const { conv, save } = await chat();
		await collections.liveDocuments.insertOne({
			_id: new ObjectId(),
			conversationId: conv._id,
			name: "a.txt",
			workingSha: "x",
			baseSha: "x",
			sessions: [],
			turnLock: { messageId: "m2", keys: [], leaseUntil: new Date(Date.now() + 60_000) },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		expect((await (await save("two")).json()).code).toBe("file_locked");
	});

	it("never changes the file's type", async () => {
		const { save, versions } = await chat();

		const res = await save(PNG);

		expect(res.status).toBe(415);
		expect(await versions()).toHaveLength(1);
	});

	it("refuses a content key that was never that version's", async () => {
		const { save } = await chat();

		const res = await save("two", { baseContentKey: sha256("other") });

		expect((await res.json()).code).toBe("conflict");
	});

	it("withholds a document its reader refuses, and takes no withheld bytes", async () => {
		const bytes = plainPdf("first");
		const { save, versions } = await chat("a.pdf", bytes, "application/pdf");
		services.extract.mockResolvedValue({
			ok: false,
			kind: "failed",
			reason: "no",
			withheld: { rule: "personal-data" },
		});

		const body = await (await save(plainPdf("second"))).json();
		expect(body.version.withheld).toEqual({ rule: "personal-data" });

		const again = await save(plainPdf("second"));
		expect((await again.json()).code).toBe("file_withheld");
		expect(await versions()).toHaveLength(2);
	});

	it("refuses a withheld base", async () => {
		const { conv, save } = await chat();
		const made = await storeDeliverable({
			conversationId: conv._id,
			name: "a.txt",
			mime: "text/plain",
			bytes: Buffer.from("made"),
			messageId: "m2",
		});
		if (!made.ok) throw new Error("store failed");
		await withholdDeliverable(conv._id, made.ref.sha256, { rule: "personal-data" });
		const [file] = await listConversationFiles(conv);
		const row = file.versions.find((v) => !v.isAttachment);

		const res = await save("two", {
			baseVersionId: row?.id,
			baseContentKey: row?.contentKey,
		});

		expect((await res.json()).code).toBe("file_withheld");
	});

	it("saves a PDF with the viewer's checks", async () => {
		const { save, versions } = await chat("a.pdf", plainPdf("first"), "application/pdf");

		const signed = await save(signedPdf());
		expect((await signed.json()).code).toBe("conflict");

		const res = await save(plainPdf("second"));
		expect(res.status).toBe(200);
		expect((await res.json()).version).toMatchObject({ current: true, author: "user" });
		expect(await versions()).toHaveLength(2);
	});

	it("answers a repeated PDF save as the first time", async () => {
		const { user, save, versions } = await chat("a.pdf", plainPdf("first"), "application/pdf");
		const uploadId = await upload(user, "a.pdf", plainPdf("second"), "application/pdf");
		const requestId = crypto.randomUUID();

		const first = await (await save(plainPdf("second"), { uploadId, requestId })).json();
		await collections.transferTickets.deleteMany({});
		const again = await (await save(plainPdf("second"), { uploadId, requestId })).json();

		expect(again).toEqual(first);
		expect(await versions()).toHaveLength(2);
	});

	it("saves beside an open Office editor, keeping what it holds", async () => {
		const first = makeOffice("docx", "first");
		const { conv, base, save, versions } = await chat(
			"a.docx",
			first,
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document"
		);
		const { ensureLive } = await import("#lib/server/documents/live/liveDocumentStore.ts");
		const { putWorkingBytes } = await import("#lib/server/documents/live/liveDocumentStore.ts");
		await ensureLive({
			conversationId: conv._id,
			name: "a.docx",
			sha: base.contentKey,
			messageId: "m2",
		});
		const typed = makeOffice("docx", "typed in the editor");
		await putWorkingBytes({
			conversationId: conv._id,
			name: "a.docx",
			bytes: typed,
			mime: base.mime,
		});

		const res = await save(makeOffice("docx", "from the app"));
		expect(res.status).toBe(200);
		const body = await res.json();

		const all = await versions();
		expect(all).toHaveLength(3);
		expect(all.some((v) => v.contentKey === sha256(typed))).toBe(true);
		expect(body.version.current).toBe(true);
		expect(body.supersededVersionId).not.toBeNull();
		const live = await collections.liveDocuments.findOne({ conversationId: conv._id });
		expect(live?.workingSha).toBe(body.version.contentKey);
	});

	it("is not found for another user, and needs a sign-in", async () => {
		const { save } = await chat();
		const other = await makeUser();
		const uploadId = await upload(other, "a.txt", "two");

		expect((await save("two", { uploadId }, other)).status).toBe(404);
		expect((await save("two", {}, null)).status).toBe(401);
	});

	it("takes no other user's upload", async () => {
		const { save } = await chat();
		const other = await makeUser();
		const uploadId = await upload(other, "a.txt", "two");

		expect((await save("two", { uploadId })).status).toBe(404);
	});
});

describe("previews", () => {
	const preview = "conversations/[id]/files/[fileId]/versions/[versionId]/preview";
	const docx = () =>
		chat(
			"a.docx",
			makeOffice("docx", "first"),
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document"
		);

	it("answers the PDF as an attachment, to the owner only", async () => {
		const { user, base, params } = await docx();
		const at = { params: { ...params, versionId: base.id } };

		const res = await call(user, "GET", preview, at);

		expect(res.status).toBe(200);
		expect(res.headers.get("content-disposition")).toContain("attachment");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await res.text()).toBe("%PDF-preview");
		expect((await call(await makeUser(), "GET", preview, at)).status).toBe(404);
		expect((await call(null, "GET", preview, at)).status).toBe(401);
	});

	it("says it is unavailable without a converter", async () => {
		const { user, base, params } = await docx();
		services.gotenberg = false;

		const res = await call(user, "GET", preview, { params: { ...params, versionId: base.id } });

		expect((await res.json()).code).toBe("unavailable");
	});
});

describe("a preview found by content", () => {
	const preview = "conversations/[id]/previews/[contentKey]";
	const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

	it("serves an attachment and a run's file, to the owner only", async () => {
		const { user, conv, base, params } = await chat("a.docx", makeOffice("docx", "first"), DOCX);
		const saved = await storeDeliverable({
			conversationId: conv._id,
			userId: user.user._id,
			name: "made.docx",
			mime: DOCX,
			bytes: makeOffice("docx", "made"),
			tool: "create_document",
			summary: "made",
		});
		if (!saved.ok) throw new Error(saved.error);

		for (const contentKey of [base.contentKey, saved.ref.sha256]) {
			const at = { params: { id: params.id, contentKey }, query: { name: "a.docx" } };
			const res = await call(user, "GET", preview, at);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-disposition")).toContain("attachment");
			expect(await res.text()).toBe("%PDF-preview");
			expect((await call(await makeUser(), "GET", preview, at)).status).toBe(404);
			expect((await call(null, "GET", preview, at)).status).toBe(401);
		}
	});

	/** Stored without the preview Cerea draws in the background, so a test counts only its own. */
	const stored = async (conversationId: ObjectId, userId: ObjectId, bytes: Buffer) => {
		services.gotenberg = false;
		const saved = await storeDeliverable({
			conversationId,
			userId,
			name: "made.docx",
			mime: DOCX,
			bytes,
			tool: "create_document",
			summary: "made",
		});
		services.gotenberg = true;
		if (!saved.ok) throw new Error(saved.error);
		return saved.ref.sha256;
	};

	it("takes an attachment before a file that only once had its bytes", async () => {
		// Bytes of this test's own: a preview is kept by content, and one already made is not redone.
		const bytes = makeOffice("docx", `attached ${new ObjectId()}`);
		const { user, conv, base, params } = await chat("a.docx", bytes, DOCX);
		const made = await stored(conv._id, user.user._id, makeOffice("docx", "made"));
		await collections.codeExecutionOutputs.updateOne(
			{ conversationId: conv._id, sha256: made },
			{ $set: { earlierShas: [base.contentKey] } }
		);
		vi.mocked(convertOfficeToPdf).mockClear();

		const res = await call(user, "GET", preview, {
			params: { id: params.id, contentKey: base.contentKey },
			query: { name: "a.docx" },
		});

		expect(res.status).toBe(200);
		expect(vi.mocked(convertOfficeToPdf).mock.calls[0]?.[0]).toEqual(bytes);
	});

	it.each(["attachment", "output"] as const)(
		"converts nothing of bytes the %s store has withheld",
		async (where) => {
			const bytes = makeOffice("docx", "first");
			const { user, conv, base, params } = await chat("a.docx", bytes, DOCX);
			await stored(conv._id, user.user._id, bytes);
			const rule = { rule: "personal-data" };
			if (where === "output") await withholdDeliverable(conv._id, base.contentKey, rule);
			else {
				await collections.blobStore.update(
					"files",
					{ filename: `${conv._id}-${base.contentKey}` },
					{ $set: { "metadata.withheldRule": rule.rule } }
				);
			}

			const res = await call(user, "GET", preview, {
				params: { id: params.id, contentKey: base.contentKey },
				query: { name: "a.docx" },
			});

			expect((await res.json()).code).toBe("file_withheld");
		}
	);

	it("converts nothing of later bytes that are withheld, asked for by the earlier ones", async () => {
		const bytes = makeOffice("docx", `later ${new ObjectId()}`);
		const { user, conv, base, params } = await chat("a.docx", bytes, DOCX);
		await stored(conv._id, user.user._id, bytes);
		const earlier = sha256(`earlier ${conv._id}`);
		await collections.codeExecutionOutputs.updateOne(
			{ conversationId: conv._id, sha256: base.contentKey },
			{ $set: { earlierShas: [earlier] } }
		);
		await collections.blobStore.update(
			"files",
			{ filename: `${conv._id}-${base.contentKey}` },
			{ $set: { "metadata.withheldRule": "personal-data" } }
		);
		vi.mocked(convertOfficeToPdf).mockClear();

		const res = await call(user, "GET", preview, {
			params: { id: params.id, contentKey: earlier },
			query: { name: "a.docx" },
		});

		expect((await res.json()).code).toBe("file_withheld");
		expect(convertOfficeToPdf).not.toHaveBeenCalled();
	});

	it("says why there is none", async () => {
		const { user, base, params } = await chat();
		const ask = async (contentKey: string) =>
			(await call(user, "GET", preview, { params: { id: params.id, contentKey } })).json();

		expect((await ask(base.contentKey)).code).toBe("unsupported_file_type");
		expect((await ask(sha256("nothing"))).code).toBe("not_found");
		services.gotenberg = false;
		const docx = await chat("a.docx", makeOffice("docx", "first"), DOCX);
		const res = await call(docx.user, "GET", preview, {
			params: { id: docx.params.id, contentKey: docx.base.contentKey },
		});
		expect(await res.json()).toMatchObject({
			code: "unavailable",
			detail: "Previews are not enabled.",
		});
	});
});

describe("the Office editor", () => {
	const open = "conversations/[id]/office-editor";
	const docx = makeOffice("docx", "first");
	const setup = async () => {
		const made = await chat(
			"a.docx",
			docx,
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document"
		);
		const body = {
			name: "a.docx",
			contentKey: sha256(docx),
			messageId: "m1",
			mode: "edit",
			language: "it",
		};
		return { ...made, at: { params: { id: made.params.id }, body } };
	};

	it("gives an app the configuration, then its status and a saved version", async () => {
		const { user, at } = await setup();

		const opened = await (await call(user, "POST", open, at)).json();
		expect(opened).toMatchObject({
			mode: "edit",
			sessionContentKey: sha256(docx),
			config: { editorConfig: { lang: "it" } },
		});
		expect(opened.config.token).toBeTruthy();

		const status = await call(user, "GET", `${open}/status`, {
			params: at.params,
			query: { name: "a.docx", sessionContentKey: opened.sessionContentKey },
		});
		expect(await status.json()).toMatchObject({ own: true, assistantWorking: false });
	});

	it("is the owner's, and unavailable when not set up", async () => {
		const { user, at } = await setup();
		const other = await makeUser();

		expect((await call(other, "POST", open, at)).status).toBe(404);
		expect((await call(null, "POST", open, at)).status).toBe(401);
		const status = {
			params: at.params,
			query: { name: "a.docx", sessionContentKey: sha256(docx) },
		};
		expect((await call(other, "GET", `${open}/status`, status)).status).toBe(404);
		const keep = { params: at.params, body: { name: "a.docx" } };
		expect((await call(other, "POST", `${open}/versions`, keep)).status).toBe(404);
		expect(await (await call(user, "POST", `${open}/versions`, keep)).json()).toEqual({
			result: "unchanged",
		});

		setOffice(false);
		expect((await (await call(user, "POST", open, at)).json()).code).toBe("unavailable");
		expect((await call(user, "GET", `${open}/status`, status)).status).toBe(503);
		expect((await call(user, "POST", `${open}/versions`, keep)).status).toBe(503);
	});
});

describe("text documents", () => {
	async function document() {
		const made = await chat();
		await collections.conversations.updateOne(
			{ _id: made.conv._id, "messages.id": "m2" },
			{
				$set: {
					"messages.$.content":
						'<artifact identifier="notes" type="text/markdown" title="Notes">\n# One\n</artifact>',
				},
			}
		);
		return { ...made, at: { id: made.params.id } };
	}
	const key = "3f0e2a52-6a2f-4a7a-9d55-0d9a3a1c2b10";
	const edit = { identifier: "notes", key, messageId: "m2", baseVersion: 1, content: "# Two" };

	it("saves an edit, signals the editor and exports", async () => {
		const { user, at } = await document();

		const beat = await call(user, "POST", "conversations/[id]/documents/editor", {
			params: at,
			body: { identifier: "notes", key, action: "beat" },
		});
		expect(await beat.json()).toEqual({ locked: false });

		const saved = await call(user, "POST", "conversations/[id]/documents/versions", {
			params: at,
			body: edit,
		});
		expect(await saved.json()).toMatchObject({
			version: 2,
			unchanged: false,
			edit: { content: "# Two", createdAt: expect.any(String) },
		});

		const file = await call(user, "GET", "conversations/[id]/documents/export", {
			params: at,
			query: { identifier: "notes", format: "pdf" },
		});
		expect(file.headers.get("content-disposition")).toContain("attachment");
		expect(await file.text()).toBe("%PDF-document");

		const word = await call(user, "POST", "conversations/[id]/documents/files", {
			params: at,
			body: { identifier: "notes", version: 2, messageId: "m2" },
		});
		expect(await word.json()).toMatchObject({
			name: "notes.docx",
			record: {
				messageId: "m2",
				files: [{ name: "notes.docx", contentKey: expect.stringMatching(/^[0-9a-f]{64}$/) }],
			},
		});
	});

	it("is the owner's, and unavailable without a converter", async () => {
		const { user, at } = await document();
		const other = await makeUser();
		const calls = [
			["POST", "editor", { body: { identifier: "notes", key, action: "beat" } }],
			["POST", "versions", { body: edit }],
			["GET", "export", { query: { identifier: "notes", format: "docx" } }],
			["POST", "files", { body: { identifier: "notes", version: 1, messageId: "m2" } }],
			["POST", "pictures", { body: { uploadId: new ObjectId().toString() } }],
		] as const;
		for (const [method, what, options] of calls) {
			const path = `conversations/[id]/documents/${what}`;
			expect((await call(other, method, path, { params: at, ...options })).status).toBe(404);
			expect((await call(null, method, path, { params: at, ...options })).status).toBe(401);
		}

		services.gotenberg = services.documents = false;
		const res = await call(user, "GET", "conversations/[id]/documents/export", {
			params: at,
			query: { identifier: "notes", format: "docx" },
		});
		expect((await res.json()).code).toBe("unavailable");
	});

	it("takes a picture from an upload and gives it back", async () => {
		const { user, at } = await document();
		const png = PNG;
		const uploadId = await upload(user, "p.png", png, "image/png");
		const add = () =>
			call(user, "POST", "conversations/[id]/documents/pictures", {
				params: at,
				body: { uploadId },
			});

		const first = await (await add()).json();
		expect(first).toEqual({
			ref: `cerea-file:${sha256(png)}`,
			sha256: sha256(png),
			type: "image/png",
		});
		expect(await (await add()).json()).toEqual(first);

		const got = await call(user, "GET", "conversations/[id]/documents/pictures/[sha256]", {
			params: { ...at, sha256: first.sha256 },
		});
		expect(got.headers.get("content-disposition")).toContain("attachment");
		expect(Buffer.from(await got.arrayBuffer())).toEqual(png);
		for (const [who, status] of [
			[await makeUser(), 404],
			[null, 401],
		] as const) {
			const no = await call(who, "GET", "conversations/[id]/documents/pictures/[sha256]", {
				params: { ...at, sha256: first.sha256 },
			});
			expect(no.status).toBe(status);
		}
		// Only pictures: the chat's text file is not reached this way.
		const text = await call(user, "GET", "conversations/[id]/documents/pictures/[sha256]", {
			params: { ...at, sha256: sha256("one") },
		});
		expect(text.status).toBe(404);
	});
});

describe("slides, tables and diagrams", () => {
	const deck = "# Title\n\n---\n\n## Two\n\n- point";

	it("answers each as an attachment to a signed-in user", async () => {
		const user = await makeUser();
		const made = [
			["slides/pdf", { content: deck }, "%PDF-deck"],
			["slides/pptx", { content: deck }, "PK-pptx"],
			["tables/xlsx", { content: "a,b\n1,2", title: "T" }, "PK-xlsx"],
			["diagrams", { source: "graph TD; a-->b" }, "png"],
			["diagrams", { source: "graph TD; a-->b", format: "svg" }, "<svg/>"],
		] as const;
		for (const [path, body, bytes] of made) {
			const res = await call(user, "POST", path, { body });
			expect(res.status, path).toBe(200);
			expect(res.headers.get("content-disposition")).toContain("attachment");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(await res.text()).toBe(bytes);
			expect((await call(null, "POST", path, { body })).status).toBe(401);
		}
		const check = await call(user, "POST", "slides/pptx/check", { body: { content: deck } });
		expect(await check.json()).toEqual({ custom: [] });
		expect((await call(user, "GET", "slides/logo")).status).toBe(404);
		expect((await call(null, "GET", "slides/logo")).status).toBe(401);
	});

	it("says what cannot be made here", async () => {
		const user = await makeUser();
		services.gotenberg = services.documents = services.diagrams = false;
		for (const [path, body] of [
			["slides/pdf", { content: deck }],
			["slides/pptx", { content: deck }],
			["slides/pptx/check", { content: deck }],
			["tables/xlsx", { content: "a\n1" }],
			["diagrams", { source: "graph TD; a-->b" }],
		] as const) {
			const res = await call(user, "POST", path, { body });
			expect((await res.json()).code, path).toBe("unavailable");
		}
	});

	it("reports what this server can make", async () => {
		const user = await makeUser();
		const features = () => apiFeatures(user.locals);
		expect(await features()).toMatchObject({
			slidesPdf: true,
			slidesPptx: true,
			tableXlsx: true,
			documentWord: true,
			documentPdf: true,
			serverDiagrams: true,
		});

		services.gotenberg = services.documents = services.diagrams = false;
		expect(await features()).toMatchObject({
			slidesPdf: false,
			slidesPptx: false,
			tableXlsx: false,
			documentWord: false,
			documentPdf: false,
			serverDiagrams: false,
		});
	});

	it("says why a diagram cannot be drawn", async () => {
		const res = await call(await makeUser(), "POST", "diagrams", { body: { source: "bad" } });

		expect((await res.json()).code).toBe("invalid_request");
	});
});

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const refusedByRule = {
	ok: false,
	kind: "failed",
	reason: "no",
	withheld: { rule: "personal-data" },
};

/** The next card listing fails: the save stops right after its version was stored. */
function stopAfterStoring() {
	vi.spyOn(collections.codeRunFiles, "updateOne").mockImplementationOnce(() => {
		throw new Error("stopped");
	});
}

/** A reply (or another process) stores `bytes` as the next version of the file. */
async function otherWriter(conversationId: ObjectId, name: string, bytes: string | Buffer) {
	const stored = await storeDeliverable({
		conversationId,
		name,
		mime: "text/plain",
		bytes: Buffer.from(bytes),
		messageId: "m2",
		tool: "sandbox",
	});
	if (!stored.ok) throw new Error("store failed");
}

describe("a new version, when something comes between", () => {
	it("is withheld as soon as it is stored", async () => {
		const bytes = plainPdf("first");
		const { user, save, versions } = await chat("a.pdf", bytes, "application/pdf");
		services.extract.mockResolvedValue(refusedByRule);
		const uploadId = await upload(user, "a.pdf", plainPdf("second"), "application/pdf");
		const requestId = crypto.randomUUID();
		stopAfterStoring();

		expect((await save("", { uploadId, requestId })).status).toBe(500);
		const made = (await versions()).find((v) => !v.isAttachment);
		expect(made?.withheld).toEqual({ rule: "personal-data" });

		const again = await (await save("", { uploadId, requestId })).json();
		expect(again.version.withheld).toEqual({ rule: "personal-data" });
	});

	it("withholds bytes it does not store again", async () => {
		const bytes = plainPdf("first");
		const { base, save, versions } = await chat("a.pdf", bytes, "application/pdf");
		services.extract.mockResolvedValue(refusedByRule);

		const body = await (await save(bytes)).json();

		expect(body).toMatchObject({ unchanged: true, version: { id: base.id } });
		expect(body.version.withheld).toEqual({ rule: "personal-data" });
		expect((await versions())[0].withheld).toEqual({ rule: "personal-data" });
	});

	it("answers a retry after a stop as a save, not as unchanged", async () => {
		const { user, save, versions } = await chat();
		const uploadId = await upload(user, "a.txt", "two");
		const requestId = crypto.randomUUID();
		stopAfterStoring();
		await save("", { uploadId, requestId });

		const body = await (await save("", { uploadId, requestId })).json();

		expect(body).toMatchObject({ unchanged: false, version: { contentKey: sha256("two") } });
		expect(await versions()).toHaveLength(2);
	});

	it("never puts its version back over a newer one on a retry", async () => {
		const { user, conv, save, versions } = await chat();
		const uploadId = await upload(user, "a.txt", "two");
		const requestId = crypto.randomUUID();
		stopAfterStoring();
		await save("", { uploadId, requestId });
		await otherWriter(conv._id, "a.txt", "written since");

		await save("", { uploadId, requestId });

		const current = (await versions()).find((v) => v.current);
		expect(current?.contentKey).toBe(sha256("written since"));
	});

	it("repeats an unchanged answer as unchanged", async () => {
		const { conv, save } = await chat();
		await otherWriter(conv._id, "a.txt", "two");
		const requestId = crypto.randomUUID();

		const first = await (await save("two", { requestId })).json();
		const again = await (await save("two", { requestId })).json();

		expect(first.unchanged).toBe(true);
		expect(again).toEqual(first);
	});

	it("names a PDF version made while it was being checked", async () => {
		const { conv, save, versions } = await chat("a.pdf", plainPdf("first"), "application/pdf");
		hooks.duringPdfCheck = () => otherWriter(conv._id, "a.pdf", plainPdf("meanwhile"));

		const body = await (await save(plainPdf("second"))).json();

		const other = (await versions()).find((v) => v.contentKey === sha256(plainPdf("meanwhile")));
		expect(other).toBeDefined();
		expect(body.supersededVersionId).toBe(other?.id);
	});

	it("names a version another writer stored while it was storing", async () => {
		const { user, conv, save, versions } = await chat();
		const uploadId = await upload(user, "a.txt", "two");
		const put = collections.blobStore.put.bind(collections.blobStore);
		const spy = vi.spyOn(collections.blobStore, "put").mockImplementationOnce(async (...args) => {
			spy.mockRestore();
			await otherWriter(conv._id, "a.txt", "meanwhile");
			return put(...args);
		});

		const body = await (await save("", { uploadId })).json();

		const other = (await versions()).find((v) => v.contentKey === sha256("meanwhile"));
		expect(body.supersededVersionId).toBe(other?.id);
	});

	it("leaves the editor on a version stored after it", async () => {
		const first = makeOffice("docx", "first");
		const { conv, base, save } = await chat("a.docx", first, DOCX);
		const { ensureLive } = await import("#lib/server/documents/live/liveDocumentStore.ts");
		await ensureLive({
			conversationId: conv._id,
			name: "a.docx",
			sha: base.contentKey,
			messageId: "m2",
		});
		const list = collections.codeRunFiles.updateOne.bind(collections.codeRunFiles);
		const spy = vi
			.spyOn(collections.codeRunFiles, "updateOne")
			.mockImplementationOnce(async (...args) => {
				spy.mockRestore();
				await otherWriter(conv._id, "a.docx", makeOffice("docx", "after"));
				return list(...args);
			});

		expect((await save(makeOffice("docx", "from the app"))).status).toBe(200);

		const live = await collections.liveDocuments.findOne({ conversationId: conv._id });
		expect(live?.workingSha).toBe(base.contentKey);
	});

	it.each(["older", "newer"])(
		"takes an earlier content key that another version had too: the %s",
		async (which) => {
			const { conv, save } = await chat();
			await otherWriter(conv._id, "a.txt", "older");
			await otherWriter(conv._id, "a.txt", "newer");
			const earlier = sha256("read before the rewrite");
			await collections.codeExecutionOutputs.updateMany(
				{ conversationId: conv._id },
				{ $set: { earlierShas: [earlier] } }
			);
			const [file] = await listConversationFiles(conv);
			const base = file.versions.find((v) => v.contentKey === sha256(which));

			const res = await save("two", { baseVersionId: base?.id, baseContentKey: earlier });

			expect(res.status).toBe(200);
		}
	);
});

describe("an app's Office session", () => {
	const URL_OK = "https://office.test/ds/cache/files/out.docx";

	async function opened() {
		const { user, conv, params, save, versions } = await chat(
			"a.docx",
			makeOffice("docx", "first"),
			DOCX
		);
		const body = {
			name: "a.docx",
			contentKey: sha256(makeOffice("docx", "first")),
			messageId: "m1",
			mode: "edit",
		};
		const at = { params: { id: params.id }, body };
		const answer = await (await call(user, "POST", "conversations/[id]/office-editor", at)).json();
		const { config } = answer;
		const commands: Array<{ c: string }> = [];
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			if (!url.endsWith("/command")) {
				return new Response(new Uint8Array(makeOffice("docx", "typed")));
			}
			commands.push(JSON.parse(String(init?.body)));
			return Response.json({ error: 0 });
		});
		const secret = ENV.CHAT_EURO_OFFICE_JWT_SECRET;
		const report = async () =>
			handleDocumentServerCallback({
				token: config.editorConfig.callbackUrl.split("/").at(-1),
				body: JSON.stringify({
					token: await signJwt(
						{ key: config.document.key, status: 6, forcesavetype: 1, url: URL_OK },
						secret,
						{ expiresInSeconds: 60 }
					),
				}),
				authorization: null,
				address: "10.0.0.1",
			});
		const read = async () => {
			const token = config.document.url.split("/").at(-1);
			const signed = await signJwt({ payload: { url: config.document.url } }, secret, {
				expiresInSeconds: 60,
			});
			return testRequest(fileRoute.GET, {
				path: `/euro-office/file/${token}`,
				routeId: "/euro-office/file/[token]" as never,
				params: { token },
				headers: { authorization: `Bearer ${signed}` },
			});
		};
		const end = async () => {
			const signInRow = await collections.appSignIns.findOne({});
			if (!signInRow) throw new Error("no sign-in");
			await endAppSignIn(signInRow._id, "removed_by_user");
		};
		return { user, conv, params, answer, commands, report, read, end, save, versions };
	}

	it("reads and saves while the sign-in stands", async () => {
		const { report, read, versions } = await opened();

		expect((await read()).status).toBe(200);
		expect((await report()).status).toBe(200);
		expect(await versions()).toHaveLength(2);
	});

	it("is refused and closed once the sign-in has ended", async () => {
		const { conv, commands, report, read, end, versions } = await opened();
		await end();

		expect((await read()).status).toBe(404);
		expect(await report()).toEqual({ status: 403, body: { error: 1 } });
		expect(await versions()).toHaveLength(1);
		expect(commands).toMatchObject([{ c: "drop" }]);
		const live = await collections.liveDocuments.findOne({ conversationId: conv._id });
		expect(live?.sessions).toEqual([]);
	});

	it("lists an app's saved version for an open editor", async () => {
		const { user, params, answer, save } = await opened();
		await save(makeOffice("docx", "from the app"));

		const status = await call(user, "GET", "conversations/[id]/office-editor/status", {
			params: { id: params.id },
			query: { name: "a.docx", sessionContentKey: answer.sessionContentKey },
		});

		expect((await status.json()).updates).toMatchObject([
			{ files: [{ name: "a.docx", contentKey: sha256(makeOffice("docx", "from the app")) }] },
		]);
	});
});

describe("diagrams", () => {
	it("draws one at a time for each user", async () => {
		const user = await makeUser();
		const other = await makeUser();
		let open = () => {};
		hooks.diagramGate = new Promise<void>((resolve) => (open = resolve));
		const draw = (as: User) => call(as, "POST", "diagrams", { body: { source: "graph TD" } });

		const answers = [draw(user), draw(user), draw(other)];
		const second = await Promise.race([answers[0], answers[1]]);
		expect((await second.json()).code).toBe("rate_limited");
		open();

		const statuses = (await Promise.all(answers)).map((r) => r.status);
		expect(statuses.sort()).toEqual([200, 200, 429]);
		expect((await draw(user)).status).toBe(200);
	});

	it("says how an SVG is to be shown", async () => {
		const { createDiagramEndpoint } = await import("#lib/api/v3/fileEdits.ts");

		expect(createDiagramEndpoint.raw?.description).toContain("no network access");
	});
});
