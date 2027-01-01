/* eslint-disable @typescript-eslint/no-non-null-assertion -- specs assert presence first */
/**
 * ADR 0150 item 3 on the file engine (ADR 0152): the copy of a shown file, its caps and
 * reservation, a page's files, versions per turn, and the sweep of sessions gone from their machine.
 * The machine is a fake that uploads over the real transfer endpoint, as galopin does.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

import { collections, ready } from "#lib/server/database.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { ownerKey, putContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import { countBlobs, removeBlobs } from "#lib/server/blobs/testing.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import {
	MAX_DELIVERABLES_PER_CONVERSATION,
	MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION,
} from "#lib/server/execution/deliverables.ts";
import * as upload from "../../../routes/api/v2/transfer/files/[[id]]/+server";
import { MACHINE_HEADER, TICKET_HEADER } from "./tickets";
import type { TransferGate } from "./agentFiles";
import {
	AGENT_COPY_DOCUMENT_MAX,
	AGENT_COPY_IMAGE_MAX,
	AGENT_COPY_MAX_BYTES,
	AGENT_COPY_MAX_COPIES,
	AGENT_COPY_TEXT_MAX,
	copyClassOf,
	copyShownFile,
	copyVerifiedShow,
	pageSources,
	verifyShow,
	toAgentArtifactDto,
	agentVersionId,
	type CopyShownInput,
} from "./agentArtifacts";
import {
	deleteScope,
	findFile,
	listAgentScopes,
	listScopeFiles,
	registerVersion,
	reserveScopeUsage,
	scopeUsage,
} from "./fileRegistry";
import {
	deviceIsUsable,
	MISSING_DAYS,
	sweepAgentSessions,
	type SweepLink,
} from "./agentSessionSweep";

const okGate: TransferGate = {
	fileWriteEnabled: () => true,
	capabilities: () => ({ fileTransfer: true }),
};
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const store = () => collections.blobStore;
// The ids of two pairing rows. What a machine sends is its own id (`machineIdOf`), never this one.
const D1 = new ObjectId().toHexString();
const D2 = new ObjectId().toHexString();
const machineIdOf = (deviceId: string) => `machine-of-${deviceId}`;
const scope = (sessionId = "s1", deviceId = D1) => ({
	kind: "agentSession" as const,
	deviceId,
	sessionId,
});

beforeAll(async () => {
	await ready;
	await store().ensureIndexes();
});
afterEach(async () => {
	await removeBlobs();
	await Promise.all([
		collections.fileRegistry.deleteMany({}),
		collections.fileScopeUsage.deleteMany({}),
		collections.agentScopeMissing.deleteMany({}),
		collections.codeDevices.deleteMany({}),
		collections.transferTickets.deleteMany({}),
		collections.transferChunks.deleteMany({}),
	]);
	await cleanupTestData();
});

interface Pushed {
	path: string;
	maxBytes: number;
}

/** A machine holding `files` by path: it uploads over the real endpoint, as galopin does. */
function fakeMachine(
	files: Record<string, string | Buffer | OpError>,
	revisions: Record<string, string> = {},
	deviceId = D1
) {
	const pushed: Pushed[] = [];
	/** The paths pushed as a page's own files, which galopin refuses secrets among. */
	const bundled: string[] = [];
	return {
		pushed,
		bundled,
		link: {
			filesPush: async (args: {
				ticket: string;
				path: string;
				maxBytes: number;
				bundled?: boolean;
			}) => {
				if (args.bundled) bundled.push(args.path);
				pushed.push({ path: args.path, maxBytes: args.maxBytes });
				const held = files[args.path];
				if (held === undefined) throw new OpError("not_found", "no such file");
				if (held instanceof OpError) throw held;
				const bytes = Buffer.from(held);
				if (bytes.length > args.maxBytes) throw new OpError("too_large", "too large");
				const ticket = (await collections.transferTickets.findOne({
					tokenHash: sha(args.ticket),
				}))!;
				const id = ticket._id.toHexString();
				// This machine's pairing row, under the ticket's owner.
				await collections.codeDevices.updateOne(
					{ _id: new ObjectId(deviceId) },
					{ $set: { userId: ticket.userId as ObjectId, machineId: machineIdOf(deviceId) } },
					{ upsert: true }
				);
				const h = {
					[TICKET_HEADER]: args.ticket,
					[MACHINE_HEADER]: machineIdOf(deviceId),
					"tus-resumable": "1.0.0",
				};
				await testRequest(upload.POST, {
					method: "POST",
					path: "/api/v2/transfer/files",
					routeId: "/api/v2/transfer/files/[[id]]",
					headers: { ...h, "upload-length": String(bytes.length) },
				});
				const done = await testRequest(upload.PATCH, {
					method: "PATCH",
					path: `/api/v2/transfer/files/${id}`,
					routeId: "/api/v2/transfer/files/[[id]]",
					headers: {
						...h,
						"upload-offset": "0",
						"content-type": "application/offset+octet-stream",
						"content-length": String(bytes.length),
					},
					body: new Uint8Array(bytes),
				});
				expect(done.status).toBe(204);
				return { sha256: sha(bytes), size: bytes.length, revision: revisions[args.path] ?? "r1" };
			},
		},
	};
}

const input = (userId: ObjectId, over: Partial<CopyShownInput> = {}): CopyShownInput => ({
	userId,
	deviceId: D1,
	sessionId: "s1",
	workspaceId: "w1",
	path: "out/report.md",
	kind: "markdown",
	shownRevision: "r1",
	callId: "call_1",
	turn: "m1",
	...over,
});
const copy = (
	link: ReturnType<typeof fakeMachine>["link"],
	i: CopyShownInput,
	gate: TransferGate = okGate
) => copyShownFile(link, i, gate);

describe("which files are copied, and how big", () => {
	it("mirrors the caps of the chat's produced files", () => {
		expect(AGENT_COPY_MAX_COPIES).toBe(MAX_DELIVERABLES_PER_CONVERSATION);
		expect(AGENT_COPY_MAX_BYTES).toBe(MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION);
		expect(AGENT_COPY_TEXT_MAX).toBe(2 << 20);
		expect(AGENT_COPY_IMAGE_MAX).toBe(8 << 20);
		expect(AGENT_COPY_DOCUMENT_MAX).toBe(30 << 20);
	});

	it("decides the class from the path for binary files and from the kind only for text", () => {
		expect(copyClassOf("a.png", "image")).toBe("image");
		expect(copyClassOf("a.pdf", "pdf")).toBe("document");
		expect(copyClassOf("a.docx", "file")).toBe("document");
		expect(copyClassOf("a.XLSX", "file")).toBe("document");
		expect(copyClassOf("a.pptx", "file")).toBe("document");
		expect(copyClassOf("a.html", "html")).toBe("text");
		expect(copyClassOf("deck.md", "slides")).toBe("text");
		expect(copyClassOf("big.log", "file")).toBeNull();
		expect(copyClassOf("a.zip", "file")).toBeNull();
		// a wrong word about a binary file is not a way to a text cap, or to a copy of anything
		expect(copyClassOf("a.zip", "html")).toBe("text");
		expect(copyClassOf("a.png", "html")).toBe("image");
	});
});

describe("copying a shown file", () => {
	it("registers an agent version with the revision read, the one shown, the call and the turn", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": "# hi" }, { "out/report.md": "r2" });
		const r = await copy(machine.link, input(userId));
		if (!r.copied) throw new Error("not copied");
		expect(r.version).toMatchObject({
			sha256: sha("# hi"),
			author: "agent",
			revision: "r2",
			shownRevision: "r1",
			callId: "call_1",
			turn: "m1",
			mime: "text/markdown",
		});
		const file = await findFile(userId, scope(), "out/report.md");
		expect(file?.versions).toHaveLength(1);
		// the revision read is not the one shown: the version says so
		expect(toAgentArtifactDto(file!).versions[0].changedSinceShown).toBe(true);
		// The share dialog names the version by this.
		expect(toAgentArtifactDto(file!).versions[0].id).toBe(agentVersionId(file!.versions[0]));
	});

	it("is not changed since shown when the revision read is the one shown", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": "# hi" });
		const r = await copy(machine.link, input(userId));
		if (!r.copied) throw new Error("not copied");
		expect(toAgentArtifactDto(r.file).versions[0].changedSinceShown).toBe(false);
	});

	it("passes the per-kind cap as the ticket's maxBytes", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({
			"a.md": "x",
			"a.png": "x",
			"a.pdf": "x",
			"a.docx": "x",
		});
		await copy(machine.link, input(userId, { path: "a.md", kind: "markdown", callId: "c1" }));
		await copy(machine.link, input(userId, { path: "a.png", kind: "image", callId: "c2" }));
		await copy(machine.link, input(userId, { path: "a.pdf", kind: "pdf", callId: "c3" }));
		await copy(machine.link, input(userId, { path: "a.docx", kind: "file", callId: "c4" }));
		expect(machine.pushed.map((p) => p.maxBytes)).toEqual([
			AGENT_COPY_TEXT_MAX,
			AGENT_COPY_IMAGE_MAX,
			AGENT_COPY_DOCUMENT_MAX,
			AGENT_COPY_DOCUMENT_MAX,
		]);
	});

	it("leaves a file that is not copied as a reference, with no push and no budget spent", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/data.zip": "x" });
		const r = await copy(machine.link, input(userId, { path: "out/data.zip", kind: "file" }));
		expect(r).toEqual({ copied: false, reason: "unsupported" });
		expect(machine.pushed).toEqual([]);
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 0, bytes: 0 });
	});

	it("says too_large when the machine refuses the cap, and hands the reservation back", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": new OpError("too_large", "too big") });
		const r = await copy(machine.link, input(userId));
		expect(r).toEqual({ copied: false, reason: "too_large" });
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 0, bytes: 0 });
		expect(await findFile(userId, scope(), "out/report.md")).toBeNull();
	});

	it("hands the reservation back when the copy fails, and rethrows", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": new OpError("unavailable", "offline") });
		await expect(copy(machine.link, input(userId))).rejects.toMatchObject({
			code: "unavailable",
		});
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 0, bytes: 0 });
	});

	it("keeps only the bytes it stored: the rest of the reservation goes back", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": "12345" });
		await copy(machine.link, input(userId));
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 1, bytes: 5 });
	});

	it("opens past the copy cap as a reference: nothing is pushed", async () => {
		const userId = new ObjectId();
		expect(
			await reserveScopeUsage(
				userId,
				scope(),
				{ copies: AGENT_COPY_MAX_COPIES, bytes: 1 },
				{ copies: AGENT_COPY_MAX_COPIES, bytes: AGENT_COPY_MAX_BYTES }
			)
		).toBe(true);
		const machine = fakeMachine({ "out/report.md": "x" });
		expect(await copy(machine.link, input(userId))).toEqual({ copied: false, reason: "cap" });
		expect(machine.pushed).toEqual([]);
	});

	it("opens past the byte cap as a reference", async () => {
		const userId = new ObjectId();
		await reserveScopeUsage(
			userId,
			scope(),
			{ copies: 1, bytes: AGENT_COPY_MAX_BYTES - 10 },
			{ copies: AGENT_COPY_MAX_COPIES, bytes: AGENT_COPY_MAX_BYTES }
		);
		const machine = fakeMachine({ "out/report.md": "x" });
		expect(await copy(machine.link, input(userId))).toEqual({ copied: false, reason: "cap" });
		expect(machine.pushed).toEqual([]);
	});

	it("counts per session, not per user", async () => {
		const userId = new ObjectId();
		await reserveScopeUsage(
			userId,
			scope("s1"),
			{ copies: AGENT_COPY_MAX_COPIES, bytes: 1 },
			{ copies: AGENT_COPY_MAX_COPIES, bytes: AGENT_COPY_MAX_BYTES }
		);
		const machine = fakeMachine({ "out/report.md": "x" });
		const r = await copy(machine.link, input(userId, { sessionId: "s2" }));
		expect(r.copied).toBe(true);
	});

	it("makes no second copy for the same show, and spends nothing on it", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": "x" });
		await copy(machine.link, input(userId));
		const again = await copy(machine.link, input(userId));
		expect(again).toMatchObject({ copied: true, added: false });
		expect(machine.pushed).toHaveLength(1);
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 1, bytes: 1 });
	});

	it("dedupes identical bytes shown again, and gives that reservation back", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": "same" });
		await copy(machine.link, input(userId));
		const second = await copy(
			machine.link,
			input(userId, { callId: "call_2", shownRevision: "r9", turn: "m2" })
		);
		expect(second).toMatchObject({ copied: true, added: false });
		expect((await findFile(userId, scope(), "out/report.md"))?.versions).toHaveLength(1);
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 1, bytes: 4 });
		expect(await countBlobs()).toBe(1);
	});

	it("makes a new version for a newer show with other bytes", async () => {
		const userId = new ObjectId();
		const files: Record<string, string> = { "out/report.md": "one" };
		const machine = fakeMachine(files);
		await copy(machine.link, input(userId));
		files["out/report.md"] = "two";
		const r = await copy(
			machine.link,
			input(userId, { callId: "call_2", shownRevision: "r2", turn: "m2" })
		);
		expect(r).toMatchObject({ copied: true, added: true });
		const file = await findFile(userId, scope(), "out/report.md");
		expect(file?.versions.map((v) => v.sha256)).toEqual([sha("one"), sha("two")]);
		expect(file?.versions.map((v) => v.callId)).toEqual(["call_1", "call_2"]);
	});

	it("keeps one version per agent turn: a later copy in the same turn replaces the version", async () => {
		const userId = new ObjectId();
		const files: Record<string, string> = { "out/report.md": "draft" };
		const machine = fakeMachine(files);
		await copy(machine.link, input(userId, { turn: "m1" }));
		files["out/report.md"] = "final";
		await copy(machine.link, input(userId, { callId: "call_2", shownRevision: "r2", turn: "m1" }));
		const file = await findFile(userId, scope(), "out/report.md");
		expect(file?.versions.map((v) => v.sha256)).toEqual([sha("final")]);
		// the replaced draft's bytes are released
		expect(await countBlobs()).toBe(1);
		// and another turn adds a version
		files["out/report.md"] = "next";
		await copy(machine.link, input(userId, { callId: "call_3", shownRevision: "r3", turn: "m2" }));
		expect(
			(await findFile(userId, scope(), "out/report.md"))?.versions.map((v) => v.sha256)
		).toEqual([sha("final"), sha("next")]);
	});

	it("never gives the machine's own digest or mime any say", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/page.html": "<h1>x</h1>" });
		const r = await copy(machine.link, input(userId, { path: "out/page.html", kind: "html" }));
		if (!r.copied) throw new Error("not copied");
		// the label comes from the path; rendering is the viewer's own sandbox
		expect(r.version.mime).toBe("text/html");
		expect(r.version.sha256).toBe(sha("<h1>x</h1>"));
	});
});

describe("a page and its files", () => {
	const PAGE = '<link rel="stylesheet" href="style.css"><img src="img/a.png">';

	it("keeps the page's source and the files it loaded as a manifest", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({
			"site/index.html": PAGE,
			"site/style.css": "h1{}",
			"site/img/a.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		});
		const r = await copy(
			machine.link,
			input(userId, {
				path: "site/index.html",
				kind: "html",
				sources: ["site/style.css", "site/img/a.png"],
			})
		);
		if (!r.copied) throw new Error("not copied");
		expect(r.version.sha256).toBe(sha(PAGE));
		expect(r.version.files).toEqual([
			{ relPath: "site/style.css", sha256: sha("h1{}"), size: 4 },
			{ relPath: "site/img/a.png", sha256: expect.any(String), size: 8 },
		]);
		// the source is stored, never an inlined document
		expect(JSON.stringify(r.version)).not.toContain("data:");
		// one copy of the session's budget, the bytes of all three files
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 1, bytes: PAGE.length + 4 + 8 });
	});

	it("takes no secret, outside, absolute, repeated or unsafe path from the list, and no more than 64", () => {
		const files = Array.from({ length: 80 }, (_, i) => `site/f${i}.js`);
		expect(
			pageSources("site/index.html", [
				"site/style.css",
				"site/style.css",
				"site/.env",
				"site/.env.production",
				"site/.env.example",
				"site/keys/id_rsa",
				"site/.ssh/config",
				"other/x.css",
				"../x.css",
				"site/../x.css",
				"/etc/passwd",
				"site\\x.css",
				"site/index.html",
				"",
				42,
				...files,
			]).slice(0, 3)
		).toEqual(["site/style.css", "site/.env.example", "site/f0.js"]);
		expect(pageSources("site/index.html", files)).toHaveLength(64);
		expect(pageSources("site/index.html", "nope")).toEqual([]);
	});

	it("leaves out a file the machine will not give, and keeps the page", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({
			"site/index.html": PAGE,
			"site/style.css": new OpError("forbidden", "secret"),
		});
		const r = await copy(
			machine.link,
			input(userId, { path: "site/index.html", kind: "html", sources: ["site/style.css"] })
		);
		if (!r.copied) throw new Error("not copied");
		expect(r.version.files).toBeUndefined();
	});

	it("takes no files for a page's kind it is not: a markdown file is one file", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "site/a.md": "x", "site/style.css": "h1{}" });
		const r = await copy(
			machine.link,
			input(userId, { path: "site/a.md", kind: "markdown", sources: ["site/style.css"] })
		);
		if (!r.copied) throw new Error("not copied");
		expect(r.version.files).toBeUndefined();
		expect(machine.pushed.map((p) => p.path)).toEqual(["site/a.md"]);
	});

	it("is a different version when the same page has other files", async () => {
		const userId = new ObjectId();
		const files: Record<string, string> = { "site/index.html": PAGE, "site/style.css": "a{}" };
		const machine = fakeMachine(files);
		const first = { path: "site/index.html", kind: "html", sources: ["site/style.css"] };
		await copy(machine.link, input(userId, first));
		files["site/style.css"] = "b{}";
		await copy(
			machine.link,
			input(userId, { ...first, callId: "call_2", shownRevision: "r2", turn: "m2" })
		);
		expect(
			(await findFile(userId, scope(), "site/index.html"))?.versions.map((v) => v.files?.[0].sha256)
		).toEqual([sha("a{}"), sha("b{}")]);
	});
});

/** A machine that also answers for a session's transcript, as galopin does. */
function showMachine(
	files: Record<string, string | Buffer | OpError>,
	session: {
		id?: string;
		workspaceId?: string;
		known?: boolean;
		messages: { id: string; parts: unknown[] }[];
		older?: { id: string; parts: unknown[] }[];
	}
) {
	const machine = fakeMachine(files);
	const calls: string[] = [];
	const toMessages = (ms: { id: string; parts: unknown[] }[]) =>
		ms.map((m) => ({ message: { id: m.id, role: "assistant" }, parts: m.parts }));
	const link = {
		...machine.link,
		sessionGet: async ({ sessionId }: { sessionId: string }) => {
			calls.push(`get ${sessionId}`);
			if (session.known === false || sessionId !== (session.id ?? "s1"))
				throw new OpError("not_found", "no such session");
			return { session: { workspaceId: session.workspaceId ?? "w1" } };
		},
		sessionSync: async () => {
			calls.push("sync");
			return {
				epoch: "e",
				seq: 1,
				snapshot: {
					messages: toMessages(session.messages),
					permissions: [],
					status: "idle",
					usage: null,
					todos: [],
					...(session.older ? { hasMore: true, before: session.messages[0]?.id ?? "m0" } : {}),
				},
			} as never;
		},
		sessionHistory: async () => {
			calls.push("history");
			return { messages: toMessages(session.older ?? []), hasMore: false } as never;
		},
	};
	return { ...machine, link, calls };
}

const shownPart = (
	callId: string,
	path: string,
	over: Record<string, unknown> = {},
	presented: Record<string, unknown> = {}
) => ({
	type: "tool",
	id: `p-${callId}`,
	messageId: "m",
	role: "assistant",
	callId,
	tool: "show_user",
	status: "completed",
	input: {},
	presented: { path, kind: "markdown", size: 4, revision: "rev-from-part", ...presented },
	...over,
});
const verified = (userId: ObjectId, over: Record<string, unknown> = {}) => ({
	userId,
	deviceId: D1,
	sessionId: "s1",
	workspaceId: "w1",
	path: "out/report.md",
	callId: "call_1",
	...over,
});

describe("copying only what the machine says it showed", () => {
	it("takes the turn, the revision shown and the kind from the machine's own record, not the request", async () => {
		const userId = new ObjectId();
		const m = showMachine(
			{ "out/report.md": "# hi" },
			{ messages: [{ id: "m7", parts: [shownPart("call_1", "out/report.md")] }] }
		);
		const r = await copyVerifiedShow(m.link, verified(userId), okGate);
		if (!r.copied) throw new Error(`not copied: ${r.reason}`);
		expect(r.version).toMatchObject({
			turn: "m7",
			shownRevision: "rev-from-part",
			callId: "call_1",
			mime: "text/markdown",
		});
	});

	it("answers cap without asking the machine when the scope is already at a cap", async () => {
		const userId = new ObjectId();
		await reserveScopeUsage(
			userId,
			scope(),
			{ copies: AGENT_COPY_MAX_COPIES, bytes: 1 },
			{ copies: AGENT_COPY_MAX_COPIES, bytes: AGENT_COPY_MAX_BYTES }
		);
		const m = showMachine(
			{ "out/report.md": "# hi" },
			{ messages: [{ id: "m7", parts: [shownPart("call_1", "out/report.md")] }] }
		);
		const r = await copyVerifiedShow(m.link, verified(userId), okGate);
		expect(r).toEqual({ copied: false, reason: "cap" });
		expect(m.calls).toEqual([]);
		expect(m.pushed).toEqual([]);
	});

	it("takes only a completed show_user call, not another tool's part carrying `presented`", async () => {
		const userId = new ObjectId();
		const m = showMachine(
			{ "out/report.md": "# hi" },
			{
				messages: [
					{
						id: "m7",
						parts: [shownPart("call_1", "out/report.md", { tool: "bash" })],
					},
				],
			}
		);
		expect(await copyVerifiedShow(m.link, verified(userId), okGate)).toEqual({
			copied: false,
			reason: "not_shown",
		});
		expect(m.pushed).toEqual([]);
	});

	it("refuses a path the call never showed, keeping nothing and reserving nothing", async () => {
		const userId = new ObjectId();
		const m = showMachine(
			{ "out/report.md": "# hi", "secret/notes.md": "x" },
			{ messages: [{ id: "m7", parts: [shownPart("call_1", "out/report.md")] }] }
		);
		const r = await copyVerifiedShow(m.link, verified(userId, { path: "secret/notes.md" }), okGate);
		expect(r).toEqual({ copied: false, reason: "not_shown" });
		expect(m.pushed).toEqual([]);
		expect(await collections.fileRegistry.countDocuments({})).toBe(0);
		expect(await collections.fileScopeUsage.countDocuments({})).toBe(0);
	});

	it("refuses a call that is not a completed show, and one that is not in the session", async () => {
		const userId = new ObjectId();
		const m = showMachine(
			{ "out/report.md": "# hi" },
			{
				messages: [
					{
						id: "m7",
						parts: [
							shownPart("running", "out/report.md", { status: "running" }),
							shownPart("failed", "out/report.md", { status: "error" }),
						],
					},
				],
			}
		);
		for (const callId of ["running", "failed", "invented"]) {
			expect(await copyVerifiedShow(m.link, verified(userId, { callId }), okGate)).toEqual({
				copied: false,
				reason: "not_shown",
			});
		}
		expect(m.pushed).toEqual([]);
	});

	it("refuses a session the machine does not have, and one in another workspace", async () => {
		const userId = new ObjectId();
		const m = showMachine(
			{ "out/report.md": "# hi" },
			{ messages: [{ id: "m7", parts: [shownPart("call_1", "out/report.md")] }] }
		);
		expect(
			await copyVerifiedShow(m.link, verified(userId, { sessionId: "made-up" }), okGate)
		).toEqual({ copied: false, reason: "not_shown" });
		expect(
			await copyVerifiedShow(m.link, verified(userId, { workspaceId: "other" }), okGate)
		).toEqual({ copied: false, reason: "not_shown" });
		expect(m.pushed).toEqual([]);
		expect(await collections.fileRegistry.countDocuments({})).toBe(0);
	});

	it("finds a show older than the newest messages, within a few pages", async () => {
		const userId = new ObjectId();
		const m = showMachine(
			{ "out/report.md": "# hi" },
			{
				messages: [{ id: "m9", parts: [] }],
				older: [{ id: "m2", parts: [shownPart("call_1", "out/report.md")] }],
			}
		);
		expect(await verifyShow(m.link, verified(userId))).toEqual({
			kind: "markdown",
			shownRevision: "rev-from-part",
			turn: "m2",
		});
		expect(m.calls).toContain("history");
	});

	it("needs no machine for a call that already has its copy", async () => {
		const userId = new ObjectId();
		const m = showMachine(
			{ "out/report.md": "# hi" },
			{ messages: [{ id: "m7", parts: [shownPart("call_1", "out/report.md")] }] }
		);
		await copyVerifiedShow(m.link, verified(userId), okGate);
		const calls = m.calls.length;
		const again = await copyVerifiedShow(m.link, verified(userId), okGate);
		expect(again).toMatchObject({ copied: true, added: false });
		expect(m.calls).toHaveLength(calls);
	});
});

describe("one version for the same bytes, and every show it stands for", () => {
	it("records the call of a show of the same bytes on the latest version, once", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": "# hi" });
		await copy(machine.link, input(userId));
		const second = await copy(machine.link, input(userId, { callId: "call_2", turn: "m2" }));
		expect(second).toMatchObject({ copied: true, added: false });
		const file = await findFile(userId, scope(), "out/report.md");
		expect(file?.versions).toHaveLength(1);
		expect(file?.versions[0].callIds).toEqual(["call_1", "call_2"]);
		// the card of the second show finds its copy without another transfer
		const pushes = machine.pushed.length;
		await copy(machine.link, input(userId, { callId: "call_2", turn: "m2" }));
		expect(machine.pushed).toHaveLength(pushes);
		expect(toAgentArtifactDto(file!).versions[0].callIds).toEqual(["call_1", "call_2"]);
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 1, bytes: 4 });
	});

	it("keeps the replaced version's calls on the version that replaces it in the same turn", async () => {
		const userId = new ObjectId();
		const files: Record<string, string> = { "out/report.md": "one" };
		const machine = fakeMachine(files);
		await copy(machine.link, input(userId, { callId: "call_1", turn: "m1" }));
		files["out/report.md"] = "two";
		await copy(machine.link, input(userId, { callId: "call_2", turn: "m1" }));
		const file = await findFile(userId, scope(), "out/report.md");
		expect(file?.versions).toHaveLength(1);
		expect(file?.versions[0].sha256).toBe(sha("two"));
		expect(file?.versions[0].callIds).toEqual(["call_1", "call_2"]);
	});

	it("bounds the calls remembered on a version", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": "same" });
		for (let i = 0; i < 55; i++)
			await copy(machine.link, input(userId, { callId: `c${i}`, turn: `m${i}` }));
		const ids = (await findFile(userId, scope(), "out/report.md"))?.versions[0].callIds ?? [];
		expect(ids).toHaveLength(50);
		expect(ids.at(-1)).toBe("c54");
	});
});

describe("refusals and reservations", () => {
	it("copies a secret file the user opened: it is theirs (ADR 0180)", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ ".env": "KEY=1", "keys/server.pem": "x" });
		for (const path of [".env", "keys/server.pem"]) {
			expect(await copy(machine.link, input(userId, { path, kind: "code" }))).toMatchObject({
				copied: true,
			});
		}
		expect(machine.pushed.map((p) => p.path)).toEqual([".env", "keys/server.pem"]);
		expect(machine.bundled).toEqual([]);
	});

	it("marks a page's own files as bundled, and never the page the user opened", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "site/index.html": "<p></p>", "site/style.css": "h1{}" });
		await copy(
			machine.link,
			input(userId, {
				path: "site/index.html",
				kind: "html",
				sources: ["site/style.css", "site/.env"],
			})
		);
		expect(machine.pushed.map((p) => p.path)).toEqual(["site/style.css", "site/index.html"]);
		expect(machine.bundled).toEqual(["site/style.css"]);
	});

	it("hands the reservation back once when handing back its excess fails after a good copy", async () => {
		const userId = new ObjectId();
		const machine = fakeMachine({ "out/report.md": "# hi" });
		const real = collections.fileScopeUsage.updateOne.bind(collections.fileScopeUsage);
		let failed = false;
		const spy = vi.spyOn(collections.fileScopeUsage, "updateOne").mockImplementation(((
			filter: Record<string, unknown>,
			...rest: unknown[]
		) => {
			// the release is the update that asks for `$gte`; fail it once
			if (
				!failed &&
				"copies" in filter &&
				(filter.copies as { $gte?: number }).$gte !== undefined
			) {
				failed = true;
				return Promise.reject(new Error("db hiccup"));
			}
			return (real as (...a: unknown[]) => unknown)(filter, ...rest);
		}) as never);
		try {
			const r = await copy(machine.link, input(userId));
			// the copy was made and is reported as made, whatever the counter did
			expect(r).toMatchObject({ copied: true, added: true });
		} finally {
			spy.mockRestore();
		}
		expect(failed).toBe(true);
		const usage = await scopeUsage(userId, scope());
		// still holding its one copy: it was not handed back a second time by the failure path
		expect(usage.copies).toBe(1);
		expect(await listScopeFiles(userId, scope())).toHaveLength(1);
	});
});

describe("the sweep of sessions gone from their machine", () => {
	const DAY = 24 * 60 * 60 * 1000;
	const T0 = new Date("2026-12-01T00:00:00Z");

	async function keep(userId: ObjectId, sessionId: string, deviceId = D1) {
		const machine = fakeMachine({ "out/report.md": `from ${sessionId}` }, {}, deviceId);
		const r = await copyShownFile(
			machine.link,
			input(userId, { sessionId, deviceId, callId: `c-${sessionId}` }),
			okGate
		);
		expect(r.copied).toBe(true);
	}

	function world(
		over: Partial<{
			online: boolean;
			listed: string[];
			complete: boolean | undefined;
			unlisted: string[];
			listFails: boolean;
			known: Set<string>;
			deviceUsable: boolean;
		}> = {}
	) {
		const calls: string[] = [];
		const opts = { online: true, listed: [] as string[], known: new Set<string>(), ...over };
		const link: SweepLink = {
			sessionList: async () => {
				calls.push("list");
				if (opts.listFails) throw new OpError("unavailable", "x");
				return {
					sessions: opts.listed.map((id) => ({ id, backend: "opencode" })),
					...(opts.complete !== undefined ? { complete: opts.complete } : {}),
					...(opts.unlisted ? { unlisted: opts.unlisted } : {}),
				};
			},
			sessionGet: async ({ sessionId }) => {
				calls.push(`get ${sessionId}`);
				if (!opts.known.has(sessionId)) throw new OpError("not_found", "no such session");
				return {};
			},
		};
		const w = {
			isOnline: () => opts.online,
			deviceExists: async () => opts.deviceUsable ?? true,
			link: () => link,
		};
		return { calls, w };
	}

	const files = async (userId: ObjectId, sessionId: string) =>
		(await listScopeFiles(userId, scope(sessionId))).length;

	it("records when a session is first missing and deletes nothing yet", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		const { w } = world({ listed: [] });
		expect(await sweepAgentSessions(w, T0)).toMatchObject({ marked: 1, deleted: 0 });
		expect(await files(userId, "s1")).toBe(1);
		const row = await collections.agentScopeMissing.findOne({ userId });
		expect(row?.missingSince).toEqual(T0);
	});

	it("deletes the copies when the session stayed missing for 7 days and the machine no longer knows it (a deleted or archived session: galopin's archive is its delete)", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		const { w } = world({ listed: [] });
		await sweepAgentSessions(w, T0);
		// six days later: not yet
		expect(
			await sweepAgentSessions(w, new Date(T0.getTime() + (MISSING_DAYS - 1) * DAY))
		).toMatchObject({ deleted: 0 });
		expect(await files(userId, "s1")).toBe(1);
		expect(await sweepAgentSessions(w, new Date(T0.getTime() + MISSING_DAYS * DAY))).toMatchObject({
			deleted: 1,
		});
		expect(await files(userId, "s1")).toBe(0);
		expect(await countBlobs()).toBe(0);
		expect(await collections.fileScopeUsage.countDocuments({ userId })).toBe(0);
	});

	it("drops the clock of a scope that no longer holds any files", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		await collections.agentScopeMissing.insertOne({
			_id: new ObjectId(),
			userId,
			scope: scope("gone"),
			scopeKey: `agent:${D1}:gone`,
			missingSince: T0,
		});
		await sweepAgentSessions(world({ listed: ["s1"] }).w, T0);
		expect(
			await collections.agentScopeMissing.countDocuments({ userId, scopeKey: `agent:${D1}:gone` })
		).toBe(0);
	});

	it("starts over when the session is listed again", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		await sweepAgentSessions(world({ listed: [] }).w, T0);
		await sweepAgentSessions(world({ listed: ["s1"] }).w, new Date(T0.getTime() + 3 * DAY));
		expect((await collections.agentScopeMissing.findOne({ userId }))?.missingSince).toBeUndefined();
		// missing again later: a new clock, so 8 days after the first mark is still too early
		await sweepAgentSessions(world({ listed: [] }).w, new Date(T0.getTime() + 4 * DAY));
		expect(
			await sweepAgentSessions(world({ listed: [] }).w, new Date(T0.getTime() + 8 * DAY))
		).toMatchObject({ deleted: 0 });
		expect(await files(userId, "s1")).toBe(1);
	});

	it("does nothing while the machine is offline: no clock starts, none advances", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		const { w, calls } = world({ online: false });
		expect(await sweepAgentSessions(w, T0)).toMatchObject({ marked: 0, deleted: 0, skipped: 1 });
		expect(calls).toEqual([]);
		expect((await collections.agentScopeMissing.findOne({ userId }))?.missingSince).toBeUndefined();
		// a clock that was running stays where it was
		await sweepAgentSessions(world({ listed: [] }).w, T0);
		await sweepAgentSessions(w, new Date(T0.getTime() + 30 * DAY));
		expect(await files(userId, "s1")).toBe(1);
	});

	it("does nothing with a listing that was cut or failed", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		await sweepAgentSessions(world({ listed: [] }).w, T0);
		const late = new Date(T0.getTime() + 30 * DAY);
		expect(await sweepAgentSessions(world({ listed: [], complete: false }).w, late)).toMatchObject({
			deleted: 0,
			skipped: 1,
		});
		expect(await sweepAgentSessions(world({ listFails: true }).w, late)).toMatchObject({
			deleted: 0,
			skipped: 1,
		});
		expect(await files(userId, "s1")).toBe(1);
	});

	it("goes on for the sessions of the agents a partial listing does not name", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		await keep(userId, "s2");
		const partial = (unlisted: string[]) => world({ complete: false, unlisted }).w;
		// s1 is seen once, so its agent is known; s2 never is.
		await sweepAgentSessions(world({ listed: ["s1"] }).w, T0);
		expect(await sweepAgentSessions(partial(["opencode"]), T0)).toMatchObject({ marked: 0 });
		expect(await sweepAgentSessions(partial(["goose"]), T0)).toMatchObject({ marked: 1 });
		expect(
			await sweepAgentSessions(partial(["goose"]), new Date(T0.getTime() + MISSING_DAYS * DAY))
		).toMatchObject({ deleted: 1 });
		expect(await files(userId, "s1")).toBe(0);
		expect(await files(userId, "s2")).toBe(1);
	});

	it("keeps a session the listing leaves out but the machine still has (cut off a long listing)", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		await sweepAgentSessions(world({ listed: [] }).w, T0);
		const late = new Date(T0.getTime() + 30 * DAY);
		const { w, calls } = world({ listed: [], known: new Set(["s1"]) });
		expect(await sweepAgentSessions(w, late)).toMatchObject({ deleted: 0 });
		expect(calls).toContain("get s1");
		expect(await files(userId, "s1")).toBe(1);
		expect((await collections.agentScopeMissing.findOne({ userId }))?.missingSince).toBeUndefined();
	});

	it("only touches the sessions of the machine it listed, and keeps the ones it lists", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		await keep(userId, "s2");
		await keep(userId, "s3", D2);
		const { w } = world({ listed: ["s1"] });
		const world2 = { ...w, isOnline: (d: string) => d === D1 };
		await sweepAgentSessions(world2, T0);
		await sweepAgentSessions(world2, new Date(T0.getTime() + 8 * DAY));
		expect(await files(userId, "s1")).toBe(1);
		expect(await files(userId, "s2")).toBe(0);
		// D2 is offline: s3 is neither marked nor deleted
		expect(await listScopeFiles(userId, scope("s3", D2))).toHaveLength(1);
	});
	it("covers a session that holds copies but has no usage counter", async () => {
		const userId = new ObjectId();
		const bytes = Buffer.from("kept");
		await putContentBlob(store(), userId, bytes);
		await registerVersion({
			userId,
			scope: scope("s9"),
			path: "out/a.md",
			provenance: { kind: "upload" },
			version: {
				sha256: sha(bytes),
				size: 4,
				mime: "text/markdown",
				author: "agent",
				at: new Date(),
			},
		});
		expect(await collections.fileScopeUsage.countDocuments({ userId })).toBe(0);
		await sweepAgentSessions(world({ listed: [] }).w, T0);
		expect(
			(await listAgentScopes())
				.filter((r) => ownerKey(r.userId) === userId.toHexString())
				.map((r) => r.missingSince)
		).toEqual([T0]);
		expect(
			await sweepAgentSessions(world({ listed: [] }).w, new Date(T0.getTime() + 8 * DAY))
		).toMatchObject({ deleted: 1 });
		expect(await listScopeFiles(userId, scope("s9"))).toHaveLength(0);
		expect(await collections.agentScopeMissing.countDocuments({ userId })).toBe(0);
	});

	it("deletes the copies of a machine whose row is gone or revoked, online or not", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		await keep(userId, "s2", D2);
		const { w, calls } = world({ online: false, deviceUsable: false });
		expect(await sweepAgentSessions(w, T0)).toMatchObject({ devicesRemoved: 2, deleted: 0 });
		expect(calls).toEqual([]);
		expect(await files(userId, "s1")).toBe(0);
		expect(await listScopeFiles(userId, scope("s2", D2))).toHaveLength(0);
		expect(await countBlobs()).toBe(0);
		expect(await collections.fileScopeUsage.countDocuments({ userId })).toBe(0);
	});

	it("knows a usable machine from a missing, revoked or another user's one", async () => {
		const userId = new ObjectId();
		const id = new ObjectId();
		expect(await deviceIsUsable(userId, id.toHexString())).toBe(false);
		expect(await deviceIsUsable(userId, "not-an-id")).toBe(false);
		const row = { _id: id, userId, machineId: "m", name: "Studio", status: "paired" } as never;
		await collections.codeDevices.insertOne(row);
		expect(await deviceIsUsable(userId, id.toHexString())).toBe(true);
		expect(await deviceIsUsable(new ObjectId(), id.toHexString())).toBe(false);
		await collections.codeDevices.updateOne({ _id: id }, { $set: { status: "revoked" } });
		expect(await deviceIsUsable(userId, id.toHexString())).toBe(false);
	});

	it("deleting a scope also drops its clock", async () => {
		const userId = new ObjectId();
		await keep(userId, "s1");
		await sweepAgentSessions(world({ listed: [] }).w, T0);
		expect(await collections.agentScopeMissing.countDocuments({ userId })).toBe(1);
		await deleteScope(userId, scope("s1"));
		expect(await collections.agentScopeMissing.countDocuments({ userId })).toBe(0);
	});
});
