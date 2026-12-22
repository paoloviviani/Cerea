/**
 * Mock of the document service (`documents/`, ADR 0103): `/v1/capabilities` and
 * `/v1/edit` with the shapes the real one answers, so a spec can drive the
 * chat's `doc_edit` tool end to end with no Python. It records what it was
 * sent (document name, bytes, body) for assertions, and refuses a call without
 * the shared secret like the real one.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

export const MOCK_DOCUMENTS_PORT = Number(process.env.MOCK_DOCUMENTS_PORT ?? 8797);
export const MOCK_DOCUMENTS_SECRET = "e2e-documents-secret";

/** What the mock returns as the edited file; a spec asserts the card's download holds it. */
export const MOCK_EDITED_DOCX = Buffer.from("PK\u0003\u0004 edited by the mock document service");
/** What the mock returns for an edit sent with `track_changes` (the real service writes revisions into the file). */
export const MOCK_TRACKED_DOCX = Buffer.from("PK\u0003\u0004 tracked changes by Cerea assistant");
/** What the mock returns as a created file (`/v1/create`). */
export const MOCK_CREATED_DOCX = Buffer.from("PK\u0003\u0004 created by the mock document service");
/** The same for a workbook and a deck: the table's "Excel" and the deck's "PowerPoint" download these. */
export const MOCK_CREATED_XLSX = Buffer.from(
	"PK\u0003\u0004 workbook made by the mock document service"
);
export const MOCK_CREATED_PPTX = Buffer.from(
	"PK\u0003\u0004 deck made by the mock document service"
);

const CREATED_FILES = {
	docx: {
		name: "sales.docx",
		type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		bytes: MOCK_CREATED_DOCX,
	},
	xlsx: {
		name: "table.xlsx",
		type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		bytes: MOCK_CREATED_XLSX,
	},
	pptx: {
		name: "deck.pptx",
		type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
		bytes: MOCK_CREATED_PPTX,
	},
} as const;

const BLOCK = (type: string, properties: Record<string, unknown>, required: string[] = []) => ({
	type: "object",
	properties: { type: { const: type }, ...properties },
	required: ["type", ...required],
});
const TEXT = { text: { type: "string" } };

export interface RecordedDocumentsCall {
	path: string;
	secret: string | undefined;
	/** The multipart body as latin1 text: enough to find the file name, bytes and JSON body. */
	body: string;
}

export function createMockDocuments(): { server: Server; calls: RecordedDocumentsCall[] } {
	const calls: RecordedDocumentsCall[] = [];
	// What /v1/edit answers instead of MOCK_EDITED_DOCX: a real editor needs a file it can open
	// (the by-hand real-editor specs set it; reset clears it).
	let editResult: Buffer | null = null;
	const server = createServer((req, res) => {
		const send = (status: number, value: unknown) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(value));
		};
		if (req.url === "/__control/health") return send(200, { ok: true });
		if (req.url === "/__control/calls") return send(200, calls);
		if (req.url === "/__control/reset") {
			calls.length = 0;
			editResult = null;
			return send(200, {});
		}
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			if (req.url === "/__control/edit-result") {
				editResult = Buffer.from(
					JSON.parse(Buffer.concat(chunks).toString("utf8")).base64 as string,
					"base64"
				);
				return send(200, {});
			}
			const secret = req.headers["x-cerea-documents-secret"] as string | undefined;
			if (secret !== MOCK_DOCUMENTS_SECRET) {
				return send(401, { error: { code: "unauthorized", message: "wrong secret" } });
			}
			if (req.url === "/v1/capabilities") {
				return send(200, {
					engine: "mock-documents/1",
					formats: {
						docx: {
							outline: true,
							read: true,
							operations: ["replace_text"],
							operation_schemas: {
								replace_text: {
									type: "object",
									properties: {
										op: { type: "string" },
										find: { type: "string" },
										replace: { type: "string" },
									},
									required: ["op", "find", "replace"],
								},
							},
							track_changes: true,
						},
						// A PDF can be filled in (the PDF viewer's specs have the assistant write one).
						pdf: {
							outline: true,
							read: true,
							operations: ["fill_form"],
							operation_schemas: {
								fill_form: {
									type: "object",
									properties: { op: { type: "string" }, values: { type: "object" } },
									required: ["op", "values"],
								},
							},
							track_changes: false,
						},
					},
					create: true,
					create_from_template: true,
					create_formats: ["docx", "xlsx", "pptx"],
					create_schemas: {
						xlsx: {
							document: {
								type: "object",
								properties: { title: { type: "string" }, sheets: { type: "array" } },
							},
							blocks: {},
							sheet: {
								type: "object",
								properties: { name: { type: "string" }, rows: { type: "array" } },
							},
						},
						pptx: {
							document: {
								type: "object",
								properties: { title: { type: "string" }, slides: { type: "array" } },
							},
							blocks: {
								paragraph: BLOCK("paragraph", TEXT),
							},
							slide: {
								type: "object",
								properties: { layout: { type: "string" }, title: { type: "string" } },
							},
						},
						docx: {
							document: {
								type: "object",
								properties: { title: { type: "string" }, blocks: { type: "array" } },
							},
							blocks: {
								heading: BLOCK("heading", { level: { type: "integer" }, ...TEXT }, ["level"]),
								table: BLOCK("table", { header: { type: "array" }, rows: { type: "array" } }, [
									"rows",
								]),
								image: BLOCK("image", { image: { type: "string" } }, ["image"]),
								chart: BLOCK(
									"chart",
									{
										chart_type: { enum: ["column", "pie"] },
										render: { enum: ["native", "image"] },
										series: { type: "array" },
									},
									["chart_type", "series"]
								),
							},
						},
					},
				});
			}
			const body = Buffer.concat(chunks).toString("latin1");
			calls.push({ path: req.url ?? "", secret, body });
			if (req.url === "/v1/edit" && body.includes('"track_changes":true')) {
				return send(200, {
					format: "docx",
					engine: "mock-documents/1",
					operations: [{ index: 0, op: "replace_text", result: { replaced: 1 } }],
					diff: ["word/document.xml:", "- Dear Acme", "+ Dear Beta"],
					verify: {
						ok: true,
						parts: 12,
						byte_identical: 11,
						changed: ["word/document.xml"],
						tracked: { ins: 1, del: 1 },
						written: { author: "Cerea assistant", revisions: 2, comments: 0 },
					},
					passed_through: [],
					file_name: "contract.docx",
					content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
					file_bytes: MOCK_TRACKED_DOCX.byteLength,
					file_base64: MOCK_TRACKED_DOCX.toString("base64"),
				});
			}
			if (req.url === "/v1/edit") {
				return send(200, {
					format: "docx",
					engine: "mock-documents/1",
					operations: [{ index: 0, op: "replace_text", result: { replaced: 1 } }],
					diff: ["word/document.xml:", "- Dear Acme", "+ Dear Beta"],
					verify: { ok: true, parts: 12, byte_identical: 11, changed: ["word/document.xml"] },
					passed_through: [],
					file_name: "contract.docx",
					content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
					file_bytes: (editResult ?? MOCK_EDITED_DOCX).byteLength,
					file_base64: (editResult ?? MOCK_EDITED_DOCX).toString("base64"),
				});
			}
			if (req.url === "/v1/create") {
				const asked = /"format":"(xlsx|pptx)"/.exec(body)?.[1] as "xlsx" | "pptx" | undefined;
				const made = CREATED_FILES[asked ?? "docx"];
				if (asked) {
					return send(200, {
						format: asked,
						engine: "mock-documents/1",
						outline: {},
						verify: { ok: true, parts: 10 },
						charts: [],
						notes: [],
						styled_from: "built-in",
						file_name: made.name,
						content_type: made.type,
						file_bytes: made.bytes.byteLength,
						file_base64: made.bytes.toString("base64"),
					});
				}
				return send(200, {
					format: "docx",
					engine: "mock-documents/1",
					outline: {
						blocks: [
							{ id: "p1", type: "heading", level: 1, text: "Sales" },
							{ id: "t1", type: "table", rows: 3, cols: 2 },
						],
						images: 1,
					},
					verify: { ok: true, parts: 18, reopened_with: "python-docx" },
					charts: [
						{ type: "column", title: "Units", series: 1, requested: "native", render: "native" },
					],
					notes: [],
					styled_from: "built-in",
					file_name: "sales.docx",
					content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
					file_bytes: MOCK_CREATED_DOCX.byteLength,
					file_base64: MOCK_CREATED_DOCX.toString("base64"),
				});
			}
			send(404, { error: { code: "not_found", message: req.url } });
		});
	});
	return { server, calls };
}

// Run directly by the Playwright `webServer` entry.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const { server } = createMockDocuments();
	server.listen(MOCK_DOCUMENTS_PORT, "127.0.0.1", () => {
		const { port } = server.address() as AddressInfo;
		console.log(`mock documents listening on ${port}`);
	});
}
