import type { ObjectId } from "mongodb";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import {
	createTestLocals,
	createTestUser,
	createTestConversation,
	cleanupTestData,
} from "#lib/server/api/__tests__/testHelpers.ts";

import { markCurrentVersion, storeDeliverable } from "#lib/server/execution/deliverables.ts";
import { GET as listDeliverables, POST } from "./+server";
import { GET } from "./[sha256]/+server";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

function uploadRequest(files: Array<{ name: string; content: string; type?: string }>): Request {
	const form = new FormData();
	for (const f of files) {
		form.append("file", new Blob([f.content], { type: f.type ?? "text/plain" }), f.name);
	}
	// A real Request so `request.formData()` behaves exactly as it does in
	// production, rather than a hand-rolled stub of just that one method.
	return new Request("http://localhost/irrelevant", { method: "POST", body: form });
}

beforeAll(async () => {
	await ready;
});

describe("POST /conversation/[id]/code-execution/output", { concurrent: false }, () => {
	afterEach(async () => {
		await cleanupTestData();
	});

	it("stores an uploaded deliverable and returns its reference", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);

		const res = await POST({
			params: { id: conv._id.toString() },
			locals,
			request: uploadRequest([{ name: "report.txt", content: "hello deliverable" }]),
		} as never);

		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			files: Array<{ name: string; size: number; sha256: string }>;
		};
		expect(body.files).toHaveLength(1);
		expect(body.files[0].name).toBe("report.txt");
		expect(body.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);

		const stored = await collections.codeExecutionOutputs.findOne({ conversationId: conv._id });
		expect(stored?.userId).toEqual(await writeOwnerKey((locals.user as { _id: ObjectId })._id));
	});

	it("makes an earlier version current when a reply's run writes its bytes again", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals, {
			messages: [{ id: "a1", from: "assistant", content: "", oneVersionPerTurn: true }],
		});
		const upload = async (content: string, messageId?: string) => {
			const request = uploadRequest([{ name: "report.txt", content }]);
			const form = await request.formData();
			if (messageId) form.append("messageId", messageId);
			await POST({
				params: { id: conv._id.toString() },
				locals,
				request: new Request("http://localhost/irrelevant", { method: "POST", body: form }),
			} as never);
			await new Promise((resolve) => setTimeout(resolve, 5));
		};
		const newest = async () => {
			const rows = await collections.codeExecutionOutputs
				.find({ conversationId: conv._id })
				.toArray();
			rows.sort((a, b) => +(b.latestAt ?? b.createdAt) - +(a.latestAt ?? a.createdAt));
			return rows[0].size;
		};

		await upload("one");
		await upload("second");
		// A code block run again names no message: nothing changes.
		await upload("one");
		expect(await newest()).toBe(6);
		await upload("one", "a1");
		expect(await newest()).toBe(3);
	});

	it("refuses a stranger's conversation with 404, not 403 — existence is not disclosed", async () => {
		const { locals: owner } = await createTestUser();
		const conv = await createTestConversation(owner);
		const { locals: stranger } = await createTestUser();

		await expect(
			POST({
				params: { id: conv._id.toString() },
				locals: stranger,
				request: uploadRequest([{ name: "x.txt", content: "x" }]),
			} as never)
		).rejects.toMatchObject({ status: 404 });
	});

	it("refuses an unauthenticated request", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);

		await expect(
			POST({
				params: { id: conv._id.toString() },
				locals: createTestLocals({ sessionId: undefined }),
				request: uploadRequest([{ name: "x.txt", content: "x" }]),
			} as never)
		).rejects.toMatchObject({ status: 401 });
	});

	it("dedups a re-uploaded identical file instead of storing it twice", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);
		const body = { name: "same.txt", content: "identical bytes" };

		const first = await POST({
			params: { id: conv._id.toString() },
			locals,
			request: uploadRequest([body]),
		} as never);
		const second = await POST({
			params: { id: conv._id.toString() },
			locals,
			request: uploadRequest([body]),
		} as never);

		const firstBody = (await first.json()) as { files: Array<{ sha256: string }> };
		const secondBody = (await second.json()) as { files: Array<{ sha256: string }> };
		expect(secondBody.files[0].sha256).toBe(firstBody.files[0].sha256);
		expect(
			await collections.codeExecutionOutputs.countDocuments({ conversationId: conv._id })
		).toBe(1);
	});
});

describe("GET /conversation/[id]/code-execution/output", { concurrent: false }, () => {
	afterEach(async () => {
		await cleanupTestData();
	});

	it("lists nothing for a conversation with no deliverables", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);

		const res = await listDeliverables({
			url: new URL("http://localhost/"),
			params: { id: conv._id.toString() },
			locals,
		} as never);

		expect(res.status).toBe(200);
		const body = (await res.json()) as { files: unknown[] };
		expect(body.files).toEqual([]);
	});

	it("lists uploaded deliverables newest first, with metadata for the panel", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);
		await POST({
			params: { id: conv._id.toString() },
			locals,
			request: uploadRequest([{ name: "first.txt", content: "one", type: "text/plain" }]),
		} as never);
		await POST({
			params: { id: conv._id.toString() },
			locals,
			request: uploadRequest([{ name: "second.csv", content: "a,b", type: "text/csv" }]),
		} as never);

		const res = await listDeliverables({
			url: new URL("http://localhost/"),
			params: { id: conv._id.toString() },
			locals,
		} as never);

		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			files: Array<{ name: string; mime: string; size: number; sha256: string; createdAt: string }>;
		};
		expect(body.files).toHaveLength(2);
		expect(body.files.map((f) => f.name)).toEqual(["second.csv", "first.txt"]);
		expect(body.files[0].mime).toBe("text/csv");
		expect(body.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(() => new Date(body.files[0].createdAt).toISOString()).not.toThrow();
	});

	it("puts a restored older version first, so the panel and the mount follow it", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);
		const id = conv._id.toString();
		const upload = (content: string) =>
			POST({
				params: { id },
				locals,
				request: uploadRequest([{ name: "form.pdf", content }]),
			} as never);
		const sha = async (content: string) =>
			((await (await upload(content)).json()) as { files: Array<{ sha256: string }> }).files[0]
				.sha256;
		const v2 = await sha("version two");
		await new Promise((r) => setTimeout(r, 5));
		await sha("version three");
		await new Promise((r) => setTimeout(r, 5));
		await markCurrentVersion(conv._id, "form.pdf", v2);

		const res = await listDeliverables({
			url: new URL("http://localhost/"),
			params: { id },
			locals,
		} as never);
		const body = (await res.json()) as {
			files: Array<{ sha256: string; latestAt?: string; version?: number }>;
		};
		expect(body.files.map((f) => f.version)).toEqual([1, 2]);
		expect(body.files[0].sha256).toBe(v2);
		expect(body.files[0].latestAt).toBeDefined();
	});

	it("lists only the versions of the branch named by `leaf`", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);
		const id = conv._id.toString();
		// Two branches: u1 - a1 and u2 - a2. A document tool on a1 made "filled".
		await collections.conversations.updateOne({ _id: conv._id }, {
			$set: {
				messages: [
					{ id: "u1", from: "user", content: "", ancestors: [], children: ["a1"] },
					{
						id: "a1",
						from: "assistant",
						content: "",
						generationId: "gen-1",
						ancestors: ["u1"],
						children: [],
					},
					{ id: "u2", from: "user", content: "", ancestors: [], children: ["a2"] },
					{ id: "a2", from: "assistant", content: "", ancestors: ["u2"], children: [] },
				],
			},
		} as never);
		await POST({
			params: { id },
			locals,
			request: uploadRequest([{ name: "shared.csv", content: "x" }]),
		} as never);
		await storeDeliverable({
			conversationId: conv._id,
			name: "filled.pdf",
			mime: "application/pdf",
			bytes: Buffer.from("filled"),
			tool: "doc_edit",
			messageId: "a1",
		});
		const list = async (query: string) =>
			(
				(await (
					await listDeliverables({
						url: new URL(`http://localhost/${query}`),
						params: { id },
						locals,
					} as never)
				).json()) as { files: Array<{ name: string }> }
			).files
				.map((f) => f.name)
				.sort();

		expect(await list("")).toEqual(["filled.pdf", "shared.csv"]);
		expect(await list("?leaf=a1")).toEqual(["filled.pdf", "shared.csv"]);
		expect(await list("?leaf=a2")).toEqual(["shared.csv"]);
		// The newest message may not be saved yet: the one before it names the branch.
		expect(await list("?leaf=not-saved&leaf=u2")).toEqual(["shared.csv"]);
		// A regenerate or an edited prompt mid-turn: the page holds the assistant message under a
		// client-minted id, and the user message's branch (u1) does not include the assistant's own
		// output. The generation names the assistant message.
		expect(await list("?leaf=client-minted&leaf=u1")).toEqual(["shared.csv"]);
		expect(await list("?generation=gen-1&leaf=client-minted&leaf=u1")).toEqual([
			"filled.pdf",
			"shared.csv",
		]);
		expect(await list("?generation=unknown&leaf=u2")).toEqual(["shared.csv"]);
	});

	it("refuses a stranger's conversation with 404, not 403", async () => {
		const { locals: owner } = await createTestUser();
		const conv = await createTestConversation(owner);
		const { locals: stranger } = await createTestUser();

		await expect(
			listDeliverables({
				url: new URL("http://localhost/"),
				params: { id: conv._id.toString() },
				locals: stranger,
			} as never)
		).rejects.toMatchObject({ status: 404 });
	});

	it("refuses an unauthenticated request", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);

		await expect(
			listDeliverables({
				url: new URL("http://localhost/"),
				params: { id: conv._id.toString() },
				locals: createTestLocals({ sessionId: undefined }),
			} as never)
		).rejects.toMatchObject({ status: 401 });
	});
});

describe("GET /conversation/[id]/code-execution/output/[sha256]", { concurrent: false }, () => {
	afterEach(async () => {
		await cleanupTestData();
	});

	it("serves the uploaded bytes back to the owner", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);
		const uploadRes = await POST({
			params: { id: conv._id.toString() },
			locals,
			request: uploadRequest([{ name: "download-me.txt", content: "the actual bytes" }]),
		} as never);
		const { files } = (await uploadRes.json()) as { files: Array<{ sha256: string }> };

		const res = await GET({
			params: { id: conv._id.toString(), sha256: files[0].sha256 },
			locals,
		} as never);

		expect(res.status).toBe(200);
		expect(await res.text()).toBe("the actual bytes");
		expect(res.headers.get("Content-Disposition")).toContain("download-me.txt");
	});

	it("refuses a non-owner", async () => {
		const { locals: owner } = await createTestUser();
		const conv = await createTestConversation(owner);
		const uploadRes = await POST({
			params: { id: conv._id.toString() },
			locals: owner,
			request: uploadRequest([{ name: "secret.txt", content: "not yours" }]),
		} as never);
		const { files } = (await uploadRes.json()) as { files: Array<{ sha256: string }> };

		const { locals: stranger } = await createTestUser();
		await expect(
			GET({
				params: { id: conv._id.toString(), sha256: files[0].sha256 },
				locals: stranger,
			} as never)
		).rejects.toMatchObject({ status: 404 });
	});

	it("404s for an unknown sha256", async () => {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals);

		await expect(
			GET({ params: { id: conv._id.toString(), sha256: "f".repeat(64) }, locals } as never)
		).rejects.toMatchObject({ status: 404 });
	});
});
