import { describe, it, expect, vi, beforeEach } from "vitest";

const docs = vi.hoisted(() => ({
	can: true,
	create: vi.fn(),
}));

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
		request: new Request("http://app/api/v2/table/xlsx", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
	} as never);

beforeEach(() => {
	docs.can = true;
	docs.create.mockReset();
	docs.create.mockResolvedValue({
		bytes: Buffer.from("PK-fake"),
		content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	});
});

describe("GET /api/v2/table/xlsx", () => {
	it("says whether the document service can make Excel files, to signed-in users only", async () => {
		await expect(GET({ locals: {} } as never)).rejects.toMatchObject({ status: 401 });
		expect(await (await GET({ locals: { sessionId: "s" } } as never)).json()).toEqual({
			available: true,
		});
		docs.can = false;
		expect(await (await GET({ locals: { sessionId: "s" } } as never)).json()).toEqual({
			available: false,
		});
	});
});

describe("POST /api/v2/table/xlsx", () => {
	it("sends the table as a sheet spec and answers the file as a download", async () => {
		const res = await post({ content: "Name,Qty\nApples,3\n", title: "Fruit list" });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-disposition")).toContain("Fruit-list.xlsx");
		expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("PK-fake");
		const [request] = docs.create.mock.calls[0];
		expect(request.format).toBe("xlsx");
		expect(request.spec.sheets[0].rows).toEqual([
			["Name", "Qty"],
			["Apples", 3],
		]);
	});

	it("refuses without a session, without a table, an empty one, or when it cannot", async () => {
		await expect(post({ content: "A\n1\n" }, {})).rejects.toMatchObject({ status: 401 });
		await expect(post("nope")).rejects.toMatchObject({ status: 400 });
		await expect(post({ content: "" })).rejects.toMatchObject({ status: 400 });
		docs.can = false;
		await expect(post({ content: "A\n1\n" })).rejects.toMatchObject({ status: 501 });
	});

	it("reports a failure of the service as 502", async () => {
		docs.create.mockRejectedValue(new DocumentsError("failed", "boom"));
		await expect(post({ content: "A\n1\n" })).rejects.toMatchObject({ status: 502 });
	});
});
