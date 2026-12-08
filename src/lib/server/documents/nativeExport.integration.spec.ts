/**
 * The exports of a native document against the real converters: Gotenberg's Chromium for the PDF and the
 * document service for Word (and for the PDF without Gotenberg). Runs only when throwaway services are named:
 *
 *   docker run -d --name nexp-gotenberg -p 127.0.0.1:35871:3000 gotenberg/gotenberg:8.38.1 gotenberg \
 *     --chromium-disable-javascript --chromium-deny-private-ips --chromium-deny-public-ips
 *   (cd documents && CEREA_DOCUMENTS_SECRET=s CEREA_DOCUMENTS_HOST=127.0.0.1 CEREA_DOCUMENTS_PORT=35872 \
 *      uv run python -m cerea_documents)
 *   TEST_GOTENBERG_URL=http://127.0.0.1:35871 TEST_DOCUMENTS_URL=http://127.0.0.1:35872 \
 *   TEST_DOCUMENTS_SECRET=s [NATIVE_EXPORT_OUT=/some/dir] \
 *     npx vitest run --project=server src/lib/server/documents/nativeExport.integration.spec.ts
 *
 * `NATIVE_EXPORT_OUT` keeps the files made, to look at them.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const gotenberg = process.env.TEST_GOTENBERG_URL;
const documents = process.env.TEST_DOCUMENTS_URL;
const out = process.env.NATIVE_EXPORT_OUT;

vi.mock("$lib/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const config: Record<string, string | undefined> = {
	CHAT_GOTENBERG_URL: gotenberg,
	CHAT_DOCUMENTS_URL: documents,
	CHAT_DOCUMENTS_SECRET: process.env.TEST_DOCUMENTS_SECRET,
};
vi.mock("$lib/server/config", () => ({ config }));

const { exportNativeDocument } = await import("./nativeExport");

const fixture = readFileSync(
	path.join(process.cwd(), "documents/tests/data/native-document.md"),
	"utf8"
);

function keep(name: string, bytes: Buffer) {
	if (!out) return;
	mkdirSync(out, { recursive: true });
	writeFileSync(path.join(out, name), bytes);
}

/** The page count, from the page tree's own `/Count`. */
function pageCount(pdf: Buffer): number {
	const counts = [...pdf.toString("latin1").matchAll(/\/Count (\d+)/g)].map((m) => Number(m[1]));
	return Math.max(0, ...counts);
}

describe.skipIf(!gotenberg)("a native document as a print-quality PDF (Gotenberg)", () => {
	it("prints every feature of the fixture", async () => {
		const made = await exportNativeDocument({
			markdown: fixture,
			title: "Native fixture",
			format: "pdf",
		});
		expect(made.engine).toBe("gotenberg");
		expect(made.bytes.subarray(0, 5).toString()).toBe("%PDF-");
		expect(pageCount(made.bytes)).toBeGreaterThanOrEqual(2);
		keep("native-gotenberg.pdf", made.bytes);
	});

	it("refuses a picture on the web, with the way out", async () => {
		await expect(
			exportNativeDocument({
				markdown: "![x](https://example.org/x.png)",
				title: "T",
				format: "pdf",
			})
		).rejects.toThrow(/never fetch pictures from the web/);
	});
});

describe.skipIf(!documents)(
	"a native document as Word and as the fallback PDF (document service)",
	() => {
		it("makes a .docx with real equations and check boxes", async () => {
			const made = await exportNativeDocument({
				markdown: fixture,
				title: "Native fixture",
				format: "docx",
			});
			expect(made.engine).toBe("documents");
			expect(made.bytes.subarray(0, 2).toString()).toBe("PK");
			expect(made.notes.join(" ")).not.toMatch(/LaTeX source/);
			keep("native.docx", made.bytes);
		});

		it("makes the fallback PDF when Gotenberg is not deployed", async () => {
			config.CHAT_GOTENBERG_URL = undefined;
			try {
				const made = await exportNativeDocument({
					markdown: fixture,
					title: "Native fixture",
					format: "pdf",
				});
				expect(made.engine).toBe("documents");
				expect(made.bytes.subarray(0, 5).toString()).toBe("%PDF-");
				keep("native-fallback.pdf", made.bytes);
			} finally {
				config.CHAT_GOTENBERG_URL = gotenberg;
			}
		});
	}
);
