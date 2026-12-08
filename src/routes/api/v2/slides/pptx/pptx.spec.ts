import { describe, it, expect, vi, beforeEach } from "vitest";

const docs = vi.hoisted(() => ({ can: true, create: vi.fn() }));

vi.mock("$lib/server/documents/client", () => {
	class DocumentsError extends Error {
		constructor(
			readonly kind: string,
			message: string
		) {
			super(message);
		}
	}
	return {
		DocumentsError,
		canCreateFormat: async () => docs.can,
		createDocument: docs.create,
	};
});

import { GET, POST } from "./+server";
import { DocumentsError } from "$lib/server/documents/client";

const post = (body: unknown, locals: object = { sessionId: "s" }) =>
	POST({
		locals,
		request: new Request("http://app/api/v2/slides/pptx", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
	} as never);

const DECK = "---\ntitle: Review\n---\n# Review\n\nsub\n\n---\n\n## Two\n\n- a\n\nNote: hi\n";

beforeEach(() => {
	docs.can = true;
	docs.create.mockReset();
	docs.create.mockResolvedValue({
		bytes: Buffer.from("PK-fake"),
		content_type: "application/x-pptx",
	});
});

describe("/api/v2/slides/pptx", () => {
	it("says whether PowerPoint files can be made, to signed-in users only", async () => {
		await expect(GET({ locals: {} } as never)).rejects.toMatchObject({ status: 401 });
		expect(await (await GET({ locals: { sessionId: "s" } } as never)).json()).toEqual({
			available: true,
		});
	});

	it("turns a Markdown deck into a pptx spec and answers the file", async () => {
		const res = await post({ content: DECK });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-disposition")).toContain("Review.pptx");
		expect(res.headers.get("x-export-dropped")).toBe("0");
		const [request, images] = docs.create.mock.calls[0];
		expect(request.format).toBe("pptx");
		expect(request.spec.slides.map((s: { layout: string }) => s.layout)).toEqual([
			"title",
			"title_content",
		]);
		expect(images).toEqual([]);
	});

	it("counts what it left out in a header", async () => {
		const res = await post({ content: '## A\n\n<video src="a.mp4"></video>\n\n- a' });
		expect(res.headers.get("x-export-dropped")).toBe("1");
	});

	it("keeps simple HTML as two columns and lists the slides it simplified, before the download", async () => {
		const deck =
			'# T\n\n---\n\n## A\n\n- x\n\n---\n\n## B\n\n<div style="display:flex"><ul><li>a</li></ul><p>b</p></div>';
		const check = await post({ content: deck, check: true });
		expect(await check.json()).toEqual({ custom: [3] });
		expect(docs.create).not.toHaveBeenCalled();
		await post({ content: deck });
		expect(docs.create.mock.calls[0][0].spec.slides[2]).toMatchObject({
			layout: "two_content",
			body: [{ type: "list" }],
			body_right: [{ type: "paragraph", text: "b" }],
		});
	});

	it("refuses an HTML deck, an empty body, no session, no service", async () => {
		await expect(post({ content: "<section><h2>A</h2></section>" })).rejects.toMatchObject({
			status: 400,
		});
		await expect(post({ content: " " })).rejects.toMatchObject({ status: 400 });
		await expect(post({ content: DECK }, {})).rejects.toMatchObject({ status: 401 });
		docs.can = false;
		await expect(post({ content: DECK })).rejects.toMatchObject({ status: 501 });
	});

	it("reports a failure of the service as 502", async () => {
		docs.create.mockRejectedValue(new DocumentsError("failed", "boom"));
		await expect(post({ content: DECK })).rejects.toMatchObject({ status: 502 });
	});
});
