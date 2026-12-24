import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What this module must get right is the *choice* and the *honesty*.
 *
 * The choice: which model reads a document — an env value first (the
 * operator who names one means it), then the Knowledge screen's stored
 * choice, then this deployment's own local extractor when the gateway flags
 * one `local: true`, then the first reader in the catalogue, then none.
 * "Automatic" is the absence of a choice, whatever it is stored as; there is
 * no value that means "read nothing", because there was one, and a
 * deployment that held it extracted no documents while the screen said it
 * would.
 *
 * The honesty: every failure comes back with a reason a person can act on —
 * a provider-side failure (429, 5xx) names the reader rather than reading as
 * "not available" — because the same answer lands on a knowledge base's
 * failed document row, where "failed" without a why sends somebody looking.
 */

const { readConfigMock, gatewayGetMock, gatewayPostMock } = vi.hoisted(() => ({
	readConfigMock: vi.fn(),
	gatewayGetMock: vi.fn(),
	gatewayPostMock: vi.fn(),
}));

vi.mock("#lib/server/config.ts", () => ({
	config: {
		CHAT_OCR_MODEL: undefined,
		CHAT_OCR_BASE_URL: undefined,
		CHAT_OCR_API_KEY: undefined,
		CHAT_PDF_IMAGE_PAGES: undefined,
		CHAT_OCR_TIMEOUT_MS: undefined,
	},
}));

vi.mock("#lib/server/knowledge/service.ts", () => ({ readConfig: readConfigMock }));

vi.mock("#lib/server/gatewayServer.ts", () => {
	class GatewayCallFailed extends Error {
		constructor(
			readonly status: number,
			message: string,
			readonly code?: string
		) {
			super(message);
			this.name = "GatewayCallFailed";
		}
	}
	class GatewayTimeout extends GatewayCallFailed {
		constructor(
			readonly elapsedMs: number,
			readonly timeoutMs: number
		) {
			super(504, "timeout");
			this.name = "GatewayTimeout";
		}
	}
	return {
		GatewayCallFailed,
		GatewayTimeout,
		gateway: { get: gatewayGetMock, post: gatewayPostMock, del: vi.fn() },
	};
});

import { config } from "#lib/server/config.ts";
import { logger } from "#lib/server/logger.ts";
import {
	assertOcrConfigValid,
	dataUri,
	documentMime,
	extractDocument,
	readerSelectsPages,
	resolveExtractorModel,
} from "./extractDocument";

const OCR_OK = {
	pages: [{ index: 0, markdown: "page one text" }],
	usage_info: { pages_processed: 1 },
};

const BYTES = new TextEncoder().encode("%PDF-1.4 not really").buffer as ArrayBuffer;

type MutableConfig = {
	CHAT_OCR_MODEL: string | undefined;
	CHAT_OCR_BASE_URL: string | undefined;
	CHAT_OCR_API_KEY: string | undefined;
};

function setEnvModel(value: string | undefined) {
	(config as unknown as MutableConfig).CHAT_OCR_MODEL = value;
}

function setEnvBaseUrl(value: string | undefined) {
	(config as unknown as MutableConfig).CHAT_OCR_BASE_URL = value;
}

function setEnvApiKey(value: string | undefined) {
	(config as unknown as MutableConfig).CHAT_OCR_API_KEY = value;
}

function jsonResponse(status: number, body: unknown): Response {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: () => Promise.resolve(body),
	} as Response;
}

const realFetch = globalThis.fetch;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	readConfigMock.mockResolvedValue({ extractorModel: undefined });
	gatewayGetMock.mockResolvedValue({ data: [] });
	setEnvModel(undefined);
	setEnvBaseUrl(undefined);
	setEnvApiKey(undefined);
	fetchMock = vi.fn();
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
	vi.clearAllMocks();
	globalThis.fetch = realFetch;
});

describe("which model reads", () => {
	it("env-fixed: CHAT_OCR_MODEL wins even over a stored screen choice", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "screen-reader" });
		setEnvModel("env-reader");
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({ bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" });

		expect(gatewayPostMock.mock.calls[0][1]).toBe("ocr");
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "env-reader" });
		expect(gatewayGetMock).not.toHaveBeenCalled();
	});

	it("stored choice: the Knowledge screen's own selection, with no env value set", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "screen-reader" });
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({ bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" });

		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "screen-reader" });
	});

	it("local extractor pre-selected: nothing chosen, the gateway flags one local", async () => {
		// A row written by the screen's old "built-in" option. It used to mean
		// "extract nothing"; it means the deployment default now.
		readConfigMock.mockResolvedValue({ extractorModel: null });
		gatewayGetMock.mockResolvedValue({
			data: [
				{ id: "mistral-ocr-4.1", kind: "ocr" },
				{ id: "markitdown", kind: "ocr", local: true },
			],
		});
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({ bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" });

		expect(gatewayGetMock).toHaveBeenCalledWith("t", "models?include=ocr");
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "markitdown" });
	});

	it("first available: no local extractor, no screen choice, no env model", async () => {
		gatewayGetMock.mockResolvedValue({
			data: [
				{ id: "chat-model", kind: "chat" },
				{ id: "mistral-ocr-4.1", kind: "ocr" },
			],
		});
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({ bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" });

		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "mistral-ocr-4.1" });
	});

	it("an old gateway with no `local` flag still resolves to the first reader", async () => {
		// `?include=ocr` against a gateway that predates the flag: a normal
		// catalogue answer, no `local` key on any card at all.
		gatewayGetMock.mockResolvedValue({ data: [{ id: "mistral-ocr-4.1", kind: "ocr" }] });
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({ bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" });

		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "mistral-ocr-4.1" });
	});

	it("none: nothing chosen and nothing in the catalogue either", async () => {
		gatewayGetMock.mockResolvedValue({ data: [{ id: "chat-model", kind: "chat" }] });

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 503 });
		expect(gatewayPostMock).not.toHaveBeenCalled();
	});

	it("resolveExtractorModel answers the same question without reading anything", async () => {
		setEnvModel("env-reader");
		await expect(resolveExtractorModel("t")).resolves.toBe("env-reader");
		setEnvModel(undefined);

		readConfigMock.mockResolvedValue({ extractorModel: "screen-reader" });
		await expect(resolveExtractorModel("t")).resolves.toBe("screen-reader");

		readConfigMock.mockResolvedValue({ extractorModel: null });
		gatewayGetMock.mockResolvedValue({
			data: [{ id: "markitdown", kind: "ocr", local: true }],
		});
		await expect(resolveExtractorModel("t")).resolves.toBe("markitdown");

		gatewayGetMock.mockResolvedValue({ data: [{ id: "chat-model" }] });
		await expect(resolveExtractorModel("t")).resolves.toBeNull();
	});
});

describe("when there is no text", () => {
	it("names the deployment, not the document, when no reader is configured", async () => {
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 503 });
		expect(answer.ok ? "" : answer.reason).toContain("No document reader is set up yet");
	});

	it("quotes the gateway's refusal for a document it cannot read", async () => {
		gatewayGetMock.mockResolvedValue({ data: [{ id: "markitdown", kind: "ocr" }] });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(
			new GatewayCallFailed(
				422,
				"This document has no text layer — it is a scan or a set of images."
			)
		);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "scan.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({
			ok: false,
			status: 422,
			reason: "This document has no text layer — it is a scan or a set of images.",
		});
	});

	it("names the reader and the rate limit, rather than a generic unavailable", async () => {
		gatewayGetMock.mockResolvedValue({ data: [{ id: "mistral-ocr-4.1", kind: "ocr" }] });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(new GatewayCallFailed(429, "the provider answered 429"));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({
			ok: false,
			status: 429,
			reason: "The document reader mistral-ocr-4.1 is rate-limited by its provider.",
		});
	});

	it("names the reader and the status on a provider-side 5xx", async () => {
		gatewayGetMock.mockResolvedValue({ data: [{ id: "mistral-ocr-4.1", kind: "ocr" }] });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(new GatewayCallFailed(503, "the provider answered 503"));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({
			ok: false,
			status: 503,
			reason:
				"The document reader mistral-ocr-4.1 is unavailable right now — its provider answered 503.",
		});
	});

	it("says a scan needs an OCR model when the reader returns no text", async () => {
		gatewayGetMock.mockResolvedValue({ data: [{ id: "markitdown", kind: "ocr" }] });
		gatewayPostMock.mockResolvedValue({ pages: [{ index: 0, markdown: "  " }] });

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "scan.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 422 });
		expect(answer.ok ? "" : answer.reason).toContain("scan needs an OCR model");
	});

	it("reads a text-layer PDF with the local reader when the OCR model is rate-limited", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "mistral-ocr-4.1" });
		gatewayGetMock.mockResolvedValue({
			data: [
				{ id: "markitdown", kind: "ocr", local: true },
				{ id: "mistral-ocr-4.1", kind: "ocr" },
			],
		});
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockImplementation(
			async (_token: string, _path: string, body: { model: string }) => {
				if (body.model === "mistral-ocr-4.1") throw new GatewayCallFailed(429, "rate limited");
				return OCR_OK;
			}
		);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "menu.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: true, text: "page one text" });
	});

	it("keeps the OCR model's reason when the local reader finds no text either", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "mistral-ocr-4.1" });
		gatewayGetMock.mockResolvedValue({
			data: [
				{ id: "markitdown", kind: "ocr", local: true },
				{ id: "mistral-ocr-4.1", kind: "ocr" },
			],
		});
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockImplementation(
			async (_token: string, _path: string, body: { model: string }) => {
				if (body.model === "mistral-ocr-4.1") throw new GatewayCallFailed(429, "rate limited");
				throw new GatewayCallFailed(422, "This document has no text layer.");
			}
		);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "scan.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({
			ok: false,
			status: 429,
			reason: "The document reader mistral-ocr-4.1 is rate-limited by its provider.",
		});
	});

	it("reads a PDF with the local reader when the chosen model is closed to this user's groups", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "group-ocr" });
		gatewayGetMock.mockResolvedValue({
			data: [
				{ id: "markitdown", kind: "ocr", local: true },
				{ id: "group-ocr", kind: "ocr" },
			],
		});
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockImplementation(
			async (_token: string, _path: string, body: { model: string }) => {
				if (body.model === "group-ocr") throw new GatewayCallFailed(403, "model_forbidden");
				return OCR_OK;
			}
		);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: true, text: "page one text" });
		expect(gatewayPostMock.mock.calls.map((c) => c[2].model)).toEqual(["group-ocr", "markitdown"]);
	});

	it("a privacy refusal withholds the file and never falls back to the local reader", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "group-ocr" });
		gatewayGetMock.mockResolvedValue({
			data: [
				{ id: "group-ocr", kind: "ocr" },
				{ id: "local-ocr", kind: "ocr", local: true },
			],
		});
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(
			new GatewayCallFailed(
				403,
				"Refused by the privacy rule 'no-health' (pipeline 'strict')",
				"routing_refused"
			)
		);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({
			ok: false,
			kind: "refused",
			status: 403,
			withheld: { rule: "no-health", pipeline: "strict" },
		});
		// One call only: the local reader was not asked.
		expect(gatewayPostMock).toHaveBeenCalledTimes(1);
	});

	it("the routing_refused code withholds even when the message does not parse", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "group-ocr" });
		gatewayGetMock.mockResolvedValue({ data: [{ id: "group-ocr", kind: "ocr" }] });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(
			new GatewayCallFailed(403, "something odd", "routing_refused")
		);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});
		expect(answer).toMatchObject({ ok: false, withheld: { rule: "unnamed" } });
	});

	it("names a rule with a quote in it, and a lookalike message without the code is not withheld", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "group-ocr" });
		gatewayGetMock.mockResolvedValue({ data: [{ id: "group-ocr", kind: "ocr" }] });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValueOnce(
			new GatewayCallFailed(
				403,
				"Refused by the privacy rule 'it's x' (pipeline 'p'q')",
				"routing_refused"
			)
		);
		const args = { bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" };
		expect(await extractDocument(args)).toMatchObject({
			withheld: { rule: "it's x", pipeline: "p'q" },
		});
		gatewayPostMock.mockRejectedValueOnce(
			new GatewayCallFailed(403, "Refused by the privacy rule 'r' (pipeline 'p')")
		);
		expect(await extractDocument(args)).not.toHaveProperty("withheld");
	});

	it("a technical failure is not a withholding", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "group-ocr" });
		gatewayGetMock.mockResolvedValue({ data: [{ id: "group-ocr", kind: "ocr" }] });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(new GatewayCallFailed(503, "upstream down"));
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});
		expect(answer.ok).toBe(false);
		expect(answer).not.toHaveProperty("withheld");
	});

	it("says plainly that the chosen reader is closed to this user and there is no local reader", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "group-ocr" });
		gatewayGetMock.mockResolvedValue({ data: [{ id: "group-ocr", kind: "ocr" }] });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(new GatewayCallFailed(403, "model_forbidden"));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, kind: "refused", status: 403 });
		const reason = (answer as { reason: string }).reason;
		expect(reason).toContain("group-ocr");
		expect(reason).toContain("isn't available to your groups");
		expect(reason).toContain("no local reader to fall back to");
		expect(reason).toContain("stored without text");
		expect(reason).toContain("enable the local reader or grant access to the model");
		expect(reason).not.toContain("model_forbidden");
	});

	it("gives the same reason, once, when the local reader is closed to this user too", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "group-ocr" });
		gatewayGetMock.mockResolvedValue({
			data: [
				{ id: "markitdown", kind: "ocr", local: true },
				{ id: "group-ocr", kind: "ocr" },
			],
		});
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(new GatewayCallFailed(403, "model_forbidden"));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, kind: "refused", status: 403 });
		const reason = (answer as { reason: string }).reason;
		expect(reason).toContain("isn't available to your groups");
		expect(reason).toContain("stored without text");
		expect(reason).not.toContain("model_forbidden");
		expect(reason.match(/isn't available to your groups/g)).toHaveLength(1);
	});

	it("names the OCR model that came back empty instead of asking for an OCR model", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "mistral-ocr-4.1" });
		gatewayGetMock.mockResolvedValue({
			data: [
				{ id: "markitdown", kind: "ocr", local: true },
				{ id: "mistral-ocr-4.1", kind: "ocr" },
			],
		});
		gatewayPostMock.mockResolvedValue({ pages: [{ index: 0, markdown: "" }] });

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "scan.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 422 });
		expect(answer.ok ? "" : answer.reason).toContain(
			"The OCR model mistral-ocr-4.1 returned no text"
		);
	});

	it("keeps the gateway's status for anything else that goes wrong", async () => {
		gatewayGetMock.mockResolvedValue({ data: [{ id: "markitdown", kind: "ocr" }] });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(new GatewayCallFailed(500, "The gateway answered 500."));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 500 });
		expect(answer.ok ? "" : answer.reason).not.toContain("no text layer");
	});

	it("refuses without a credential rather than pretending to have read", async () => {
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: undefined,
		});

		expect(answer).toMatchObject({ ok: false, status: 401 });
		expect(gatewayPostMock).not.toHaveBeenCalled();
	});
});

describe("boot-time config validation", () => {
	it("throws when a base URL is set but no model is named", () => {
		setEnvBaseUrl("https://api.mistral.ai/v1");
		setEnvModel(undefined);

		expect(() => assertOcrConfigValid()).toThrow(/CHAT_OCR_MODEL/);
	});

	it("does not throw with neither set, or with both set", () => {
		expect(() => assertOcrConfigValid()).not.toThrow();

		setEnvBaseUrl("https://api.mistral.ai/v1");
		setEnvModel("mistral-ocr-latest");
		expect(() => assertOcrConfigValid()).not.toThrow();
	});
});

describe("direct mode: CHAT_OCR_BASE_URL set, no gateway", () => {
	beforeEach(() => {
		setEnvBaseUrl("https://api.mistral.ai/v1");
		setEnvModel("mistral-ocr-latest");
	});

	it("resolveExtractorModel answers CHAT_OCR_MODEL directly, overriding the Knowledge screen", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "screen-reader" });

		await expect(resolveExtractorModel("t")).resolves.toBe("mistral-ocr-latest");
		expect(readConfigMock).not.toHaveBeenCalled();
	});

	it("posts to {baseUrl}/ocr directly with a bearer key, never touching the gateway", async () => {
		setEnvApiKey("secret-key");
		fetchMock.mockResolvedValue(jsonResponse(200, OCR_OK));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: true, text: "page one text", pages: 1 });
		expect(gatewayPostMock).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://api.mistral.ai/v1/ocr");
		expect(init.headers.Authorization).toBe("Bearer secret-key");
		const body = JSON.parse(init.body);
		expect(body.model).toBe("mistral-ocr-latest");
		expect(body.document.type).toBe("document_url");
	});

	it("rejects a non-PDF document with the spelled-out reason, never calling the endpoint", async () => {
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			filename: "a.docx",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 422 });
		expect(answer.ok ? "" : answer.reason).toContain("PDFs only");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects an oversized document before ever calling the endpoint", async () => {
		const big = new ArrayBuffer(11 * 1024 * 1024);

		const answer = await extractDocument({
			bytes: big,
			mime: "application/pdf",
			filename: "big.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 413 });
		expect(answer.ok ? "" : answer.reason).toContain("too large");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("quotes the endpoint's error message when its envelope has one", async () => {
		fetchMock.mockResolvedValue(
			jsonResponse(400, { error: { message: "document_url must be a valid data URI" } })
		);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({
			ok: false,
			status: 400,
			reason: "document_url must be a valid data URI",
		});
	});

	it("names the reader and the status for a 5xx with no parseable error body", async () => {
		fetchMock.mockResolvedValue({
			ok: false,
			status: 500,
			json: () => Promise.reject(new Error("not json")),
		});

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({
			ok: false,
			status: 500,
			reason:
				"The document reader mistral-ocr-latest is unavailable right now — its provider answered 500.",
		});
	});

	it("degrades the same way when the network call itself throws", async () => {
		fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 502 });
	});

	it("degrades when a 200 response body cannot be parsed as JSON", async () => {
		fetchMock.mockResolvedValue({
			ok: true,
			status: 200,
			json: () => Promise.reject(new Error("not json")),
		});

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 502 });
	});

	it("says the endpoint returned no text when pages carry none", async () => {
		fetchMock.mockResolvedValue(jsonResponse(200, { pages: [{ index: 0, markdown: "  " }] }));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "scan.pdf",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, status: 422 });
		expect(answer.ok ? "" : answer.reason).toContain("returned no text");
	});
});

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MODELS = {
	data: [
		{ id: "mistral-ocr-4.1", kind: "ocr" },
		{ id: "markitdown", kind: "ocr", local: true },
	],
};

describe("routing: which reader takes which format", () => {
	it("never sends a .docx to the OCR model — not the env one, not the screen's", async () => {
		setEnvModel("mistral-ocr-4.1");
		readConfigMock.mockResolvedValue({ extractorModel: "mistral-ocr-4.1" });
		gatewayGetMock.mockResolvedValue(MODELS);
		gatewayPostMock.mockResolvedValue(OCR_OK);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: DOCX,
			filename: "m.docx",
			token: "t",
		});

		expect(answer.ok).toBe(true);
		expect(gatewayPostMock).toHaveBeenCalledTimes(1);
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "markitdown" });
		expect(gatewayPostMock.mock.calls[0][2].document.document_url).toMatch(
			/^data:application\/vnd\.openxmlformats/
		);
	});

	it("sends every non-PDF Office format to the local reader", async () => {
		setEnvModel("mistral-ocr-4.1");
		gatewayGetMock.mockResolvedValue(MODELS);
		gatewayPostMock.mockResolvedValue(OCR_OK);
		for (const mime of [
			"application/msword",
			"application/vnd.ms-excel",
			"application/vnd.openxmlformats-officedocument.presentationml.presentation",
			"application/vnd.oasis.opendocument.text",
			"application/epub+zip",
		]) {
			gatewayPostMock.mockClear();
			await extractDocument({ bytes: BYTES, mime, filename: "f", token: "t" });
			expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "markitdown" });
		}
	});

	it("still sends a PDF to the selected OCR model", async () => {
		setEnvModel("mistral-ocr-4.1");
		gatewayGetMock.mockResolvedValue(MODELS);
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({ bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" });

		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "mistral-ocr-4.1" });
	});

	it("with no local reader a .docx fails saying so, and nothing is sent to the OCR model", async () => {
		setEnvModel("mistral-ocr-4.1");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "mistral-ocr-4.1", kind: "ocr" }] });

		const answer = await extractDocument({
			bytes: BYTES,
			mime: DOCX,
			filename: "m.docx",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, kind: "no-reader", status: 503 });
		expect(answer.ok ? "" : answer.reason).toContain("No reader for Word documents");
		expect(gatewayPostMock).not.toHaveBeenCalled();
	});

	it("an unreachable catalogue is the same clear failure, not a call to the OCR model", async () => {
		setEnvModel("mistral-ocr-4.1");
		gatewayGetMock.mockRejectedValue(new Error("connection refused"));

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/vnd.ms-excel",
			filename: "f.xls",
			token: "t",
		});

		expect(answer).toMatchObject({ ok: false, kind: "no-reader" });
		expect(answer.ok ? "" : answer.reason).toContain("spreadsheets");
		expect(gatewayPostMock).not.toHaveBeenCalled();
	});
});

describe("the kind of every failure travels with its reason", () => {
	const GatewayCallFailed = async () =>
		(await import("#lib/server/gatewayServer.ts")).GatewayCallFailed;

	async function pdf() {
		readConfigMock.mockResolvedValue({ extractorModel: "reader" });
		return extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});
	}

	it("a refusal from the reader carries its own words", async () => {
		const Failed = await GatewayCallFailed();
		gatewayPostMock.mockRejectedValue(
			new Failed(422, "this is a legacy .doc; antiword is missing")
		);
		expect(await pdf()).toMatchObject({
			ok: false,
			kind: "refused",
			reason: "this is a legacy .doc; antiword is missing",
		});
	});

	it("another 4xx is a refusal too, not 'could not be reached'", async () => {
		const Failed = await GatewayCallFailed();
		gatewayPostMock.mockRejectedValue(new Failed(415, "unsupported media type"));
		expect(await pdf()).toMatchObject({
			ok: false,
			kind: "refused",
			reason: "unsupported media type",
		});
	});

	it("a provider failure or a network error is unreachable", async () => {
		const Failed = await GatewayCallFailed();
		gatewayPostMock.mockRejectedValue(new Failed(503, "upstream"));
		expect(await pdf()).toMatchObject({ ok: false, kind: "unreachable" });
		gatewayPostMock.mockRejectedValue(new Error("ECONNRESET"));
		expect(await pdf()).toMatchObject({ ok: false, kind: "unreachable", status: 502 });
	});

	it("a PDF with no text is no-text; an Office file with none is empty, with no scan advice", async () => {
		gatewayPostMock.mockResolvedValue({ pages: [{ markdown: " " }] });
		expect(await pdf()).toMatchObject({ ok: false, kind: "no-text" });

		gatewayGetMock.mockResolvedValue(MODELS);
		const empty = await extractDocument({
			bytes: BYTES,
			mime: DOCX,
			filename: "m.docx",
			token: "t",
		});
		expect(empty).toMatchObject({ ok: false, kind: "empty" });
		expect(empty.ok ? "" : empty.reason).not.toMatch(/scan|OCR/);
	});

	it("no reader and no credential are their own kinds", async () => {
		expect(
			await extractDocument({
				bytes: BYTES,
				mime: "application/pdf",
				filename: "a.pdf",
				token: "t",
			})
		).toMatchObject({ kind: "no-reader" });
		expect(
			await extractDocument({
				bytes: BYTES,
				mime: "application/pdf",
				filename: "a.pdf",
				token: undefined,
			})
		).toMatchObject({ kind: "no-credential" });
	});
});

describe("documentMime: a container whose name says Office is a candidate", () => {
	it("maps a compound file by its extension to the binary generation", () => {
		expect(documentMime("application/x-cfb", "menu.doc.docx")).toBe("application/msword");
		expect(documentMime("application/x-cfb", "Old.DOC")).toBe("application/msword");
		expect(documentMime("application/x-cfb", "t.xlsx")).toBe("application/vnd.ms-excel");
		expect(documentMime("application/x-cfb", "t.ppt")).toBe("application/vnd.ms-powerpoint");
	});

	it("leaves a compound file with another name alone", () => {
		expect(documentMime("application/x-cfb", "setup.msi")).toBe("application/x-cfb");
	});

	it("takes a plain zip named for an Office format, and nothing else zip-shaped", () => {
		expect(documentMime("application/zip", "m.docx")).toBe(DOCX);
		expect(documentMime("application/zip", "backup.zip")).toBe("application/zip");
	});

	it("keeps an already-known type", () => {
		expect(documentMime("application/pdf", "weird.docx")).toBe("application/pdf");
		expect(documentMime(DOCX, "m.docx")).toBe(DOCX);
	});
});

describe("a PDF's scanned pages as page images", () => {
	const JPEG = Buffer.from("fake-jpeg-bytes").toString("base64");
	const img = (page: number, mime = "image/jpeg") => ({ page, mime, data: JPEG });
	// A four-page PDF: text, scan, text, scan.
	const mixed = (extra: Record<string, unknown> = {}) => ({
		pages: [
			{ index: 0, markdown: "Page one has plenty of real text on it." },
			{ index: 1, markdown: "" },
			{ index: 2, markdown: "Page three also has plenty of real text." },
			{ index: 3, markdown: "" },
		],
		usage_info: { pages_processed: 4 },
		page_images: [img(4), img(2)],
		page_count: 4,
		truncated: false,
		...extra,
	});
	const ask = (pageImages: boolean | undefined = true) =>
		extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "scan.pdf",
			token: "t",
			pageImages,
		});
	const setLimit = (value: string | undefined) =>
		((config as unknown as { CHAT_PDF_IMAGE_PAGES?: string }).CHAT_PDF_IMAGE_PAGES = value);

	beforeEach(() => {
		setLimit(undefined);
		gatewayGetMock.mockResolvedValue(MODELS);
	});

	it("asks the local reader for pages whatever model the caller has, and puts text and scans back in page order", async () => {
		gatewayPostMock.mockResolvedValue(mixed());

		const answer = await ask();

		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({
			model: "markitdown",
			page_images: { max_pages: 20, long_side: 1280 },
		});
		expect(answer.ok).toBe(true);
		if (!answer.ok) return;
		expect(answer.text).toBe(
			[
				"Page one has plenty of real text on it.",
				"[[cerea:scan-page:2]]",
				"Page three also has plenty of real text.",
				"[[cerea:scan-page:4]]",
			].join("\n\n")
		);
		expect(answer.scan?.images.map((image) => image.page)).toEqual([2, 4]);
		expect(answer.scan).toMatchObject({ pageCount: 4, scannedTotal: 2, truncated: false });
		expect(answer.scan?.images[0].bytes.toString()).toBe("fake-jpeg-bytes");
	});

	it("a fully scanned PDF is text-less but still a success, with every page an image", async () => {
		gatewayPostMock.mockResolvedValue({
			pages: [
				{ index: 0, markdown: "" },
				{ index: 1, markdown: "" },
			],
			page_images: [img(1), img(2)],
			page_count: 2,
			truncated: false,
		});

		const answer = await ask();

		expect(answer).toMatchObject({
			ok: true,
			text: "[[cerea:scan-page:1]]\n\n[[cerea:scan-page:2]]",
			scan: { scannedTotal: 2 },
		});
	});

	it("says which scan pages were not read when the reader hit its limit", async () => {
		gatewayPostMock.mockResolvedValue({
			pages: [
				{ index: 0, markdown: "" },
				{ index: 1, markdown: "" },
				{ index: 2, markdown: "" },
			],
			page_images: [img(1), img(2)],
			page_count: 3,
			truncated: true,
		});

		const answer = await ask();

		if (!answer.ok) throw new Error("expected success");
		expect(answer.text).toContain("Page 3 is a scan that was not read");
		expect(answer.scan).toMatchObject({ pageCount: 3, scannedTotal: 3, truncated: true });
		expect(answer.scan?.images).toHaveLength(2);
	});

	it("keeps only well-formed images, each page once, at most the limit", async () => {
		setLimit("3");
		gatewayPostMock.mockResolvedValue({
			pages: [],
			page_images: [
				img(1, "image/gif"),
				{ page: 2, mime: "image/jpeg" },
				{ page: 3, mime: "image/jpeg", data: "" },
				{ page: 0, mime: "image/jpeg", data: JPEG },
				img(4),
				img(4),
				img(5),
				img(6),
				img(7),
			],
			page_count: 7,
		});

		const answer = await ask();

		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ page_images: { max_pages: 3 } });
		if (!answer.ok) throw new Error("expected success");
		expect(answer.scan?.images.map((image) => image.page)).toEqual([4, 5, 6]);
	});

	it("CHAT_PDF_IMAGE_PAGES=0 turns it off: no request for pages, the old no-text answer", async () => {
		setLimit("0");
		gatewayPostMock.mockResolvedValue({ pages: [{ markdown: "" }] });

		const answer = await ask();

		expect(gatewayPostMock.mock.calls[0][2]).not.toHaveProperty("page_images");
		expect(answer).toMatchObject({ ok: false, kind: "no-text" });
	});

	it("an unreadable setting falls back to 20, and a huge one is clamped", async () => {
		gatewayPostMock.mockResolvedValue({ pages: [{ markdown: "" }] });
		setLimit("lots");
		await ask();
		setLimit("500");
		await ask();
		expect(gatewayPostMock.mock.calls[0][2].page_images.max_pages).toBe(20);
		expect(gatewayPostMock.mock.calls[1][2].page_images.max_pages).toBe(50);
	});

	it("never asks a remote OCR model for pages", async () => {
		setEnvModel("mistral-ocr-4.1");
		gatewayPostMock.mockResolvedValue({ pages: [{ markdown: "" }] });

		const answer = await ask();

		// The remote model itself is never asked for pages (its empty answer then
		// sends the PDF to the local reader, which is: see the fallback test below).
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "mistral-ocr-4.1" });
		expect(gatewayPostMock.mock.calls[0][2]).not.toHaveProperty("page_images");
		expect(answer).toMatchObject({ ok: false, kind: "empty" });
	});

	it("asks only when the caller can use the pages: not for a knowledge base's text", async () => {
		gatewayPostMock.mockResolvedValue(OCR_OK);
		await ask(false);
		await ask(undefined as never);
		// `undefined` defaults to false in the options object, `ask` above defaults to true.
		await extractDocument({ bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" });
		expect(gatewayPostMock.mock.calls[0][2]).not.toHaveProperty("page_images");
		expect(gatewayPostMock.mock.calls[2][2]).not.toHaveProperty("page_images");
	});

	it("a PDF whose pages all have text is the ordinary answer, whatever was asked", async () => {
		gatewayPostMock.mockResolvedValue({ ...OCR_OK, page_images: [] });

		const answer = await ask();

		expect(answer).toMatchObject({ ok: true, text: "page one text" });
		expect(answer.ok && answer.scan).toBeFalsy();
	});

	it("the local reader reached as a fallback is asked for pages too, under the same rules", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "mistral-ocr-4.1" });
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockImplementation(
			async (_token: string, _path: string, body: { model: string }) => {
				if (body.model === "mistral-ocr-4.1") throw new GatewayCallFailed(429, "rate limited");
				return mixed();
			}
		);

		const answer = await ask();

		const calls = gatewayPostMock.mock.calls.map((call) => call[2]);
		// The remote model is never asked for pages; the local one is.
		expect(calls[0]).toMatchObject({ model: "mistral-ocr-4.1" });
		expect(calls[0]).not.toHaveProperty("page_images");
		expect(calls[1]).toMatchObject({ model: "markitdown", page_images: { max_pages: 20 } });
		expect(answer.ok && answer.scan?.images.map((image) => image.page)).toEqual([2, 4]);

		// And not when the caller cannot use pages, or the setting is 0.
		gatewayPostMock.mockClear();
		await ask(false);
		expect(gatewayPostMock.mock.calls[1][2]).not.toHaveProperty("page_images");
		gatewayPostMock.mockClear();
		setLimit("0");
		await ask();
		expect(gatewayPostMock.mock.calls[1][2]).not.toHaveProperty("page_images");
	});
});

describe("the document reader's deadline", () => {
	const SLOW_PDF = {
		bytes: BYTES,
		mime: "application/pdf",
		filename: "fifty-pages.pdf",
		token: "t",
	};

	beforeEach(() => {
		gatewayGetMock.mockResolvedValue({ data: [{ id: "markitdown", kind: "ocr" }] });
		gatewayPostMock.mockResolvedValue(OCR_OK);
	});

	it("gives the gateway call three minutes by default, not the runtime's short default", async () => {
		await extractDocument(SLOW_PDF);
		expect(gatewayPostMock.mock.calls[0][3]).toEqual({ timeoutMs: 180_000 });
	});

	it("takes the deadline from CHAT_OCR_TIMEOUT_MS", async () => {
		(config as unknown as Record<string, string>).CHAT_OCR_TIMEOUT_MS = "300000";
		try {
			await extractDocument(SLOW_PDF);
			expect(gatewayPostMock.mock.calls[0][3]).toEqual({ timeoutMs: 300_000 });
		} finally {
			(config as unknown as Record<string, string | undefined>).CHAT_OCR_TIMEOUT_MS = undefined;
		}
	});

	it("says which setting to raise, and logs the elapsed time, when the reader outlasts it", async () => {
		const { GatewayTimeout } = await import("#lib/server/gatewayServer.ts");
		gatewayPostMock.mockRejectedValue(new GatewayTimeout(180_020, 180_000));
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

		const answer = await extractDocument(SLOW_PDF);

		expect(answer).toMatchObject({ ok: false, kind: "unreachable", status: 504 });
		const reason = answer.ok ? "" : answer.reason;
		expect(reason).toContain("CHAT_OCR_TIMEOUT_MS");
		expect(reason).toContain("180s");
		const logged = warn.mock.calls.find((c) =>
			String(c[1]).startsWith("document_extraction_timeout")
		);
		expect(logged?.[0]).toMatchObject({ elapsedMs: 180_020, timeoutMs: 180_000 });
		expect(String(logged?.[1])).toContain("raise CHAT_OCR_TIMEOUT_MS");
		warn.mockRestore();
	});

	it("applies the deadline to the direct OCR endpoint too", async () => {
		setEnvBaseUrl("https://ocr.example");
		setEnvModel("mistral-ocr-latest");
		fetchMock.mockImplementation((_url: string, init: RequestInit) =>
			Promise.reject(init.signal?.reason ?? new Error("no signal was set"))
		);
		const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const controller = new AbortController();
			controller.abort(new DOMException("timed out", "TimeoutError"));
			return controller.signal;
		});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

		const answer = await extractDocument(SLOW_PDF);

		expect(spy).toHaveBeenCalledWith(180_000);
		expect(answer).toMatchObject({ ok: false, status: 504 });
		expect(answer.ok ? "" : answer.reason).toContain("CHAT_OCR_TIMEOUT_MS");
		spy.mockRestore();
		warn.mockRestore();
	});
});

describe("a chosen reader (a user's default, or a knowledge base's)", () => {
	const WITH_ENGINES = {
		data: [
			{ id: "mistral-ocr-4.1", kind: "ocr" },
			{ id: "markitdown", kind: "ocr", local: true },
			{ id: "docling", kind: "ocr", local: true },
			{ id: "gpt-4o", kind: "chat" },
		],
	};

	it("reads a PDF with the chosen model instead of the deployment's default", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "markitdown" });
		gatewayGetMock.mockResolvedValue(WITH_ENGINES);
		gatewayPostMock.mockResolvedValue(OCR_OK);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "mistral-ocr-4.1",
		});

		expect(answer.ok).toBe(true);
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "mistral-ocr-4.1" });
	});

	it("a chosen reader beats the CHAT_OCR_MODEL default too", async () => {
		setEnvModel("markitdown");
		gatewayGetMock.mockResolvedValue(WITH_ENGINES);
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "docling",
		});

		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "docling" });
	});

	it("without a choice the deployment's default still reads", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "markitdown" });
		gatewayGetMock.mockResolvedValue(WITH_ENGINES);
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: null,
		});

		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "markitdown" });
	});

	it("a reader this user may not use falls back to the default, and says so in the log", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "markitdown" });
		gatewayGetMock.mockResolvedValue(WITH_ENGINES);
		gatewayPostMock.mockResolvedValue(OCR_OK);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);

		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "revoked-ocr",
		});

		expect(answer.ok).toBe(true);
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "markitdown" });
		expect(
			warn.mock.calls.some((call) => String(call[1]).startsWith("document_reader_fallback"))
		).toBe(true);
		warn.mockRestore();
	});

	it("an Office file goes to the chosen reader when it is local, else the local default", async () => {
		gatewayGetMock.mockResolvedValue(WITH_ENGINES);
		gatewayPostMock.mockResolvedValue(OCR_OK);

		await extractDocument({
			bytes: BYTES,
			mime: DOCX,
			filename: "m.docx",
			token: "t",
			readerModel: "docling",
		});
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "docling" });

		gatewayPostMock.mockClear();
		await extractDocument({
			bytes: BYTES,
			mime: DOCX,
			filename: "m.docx",
			token: "t",
			readerModel: "mistral-ocr-4.1",
		});
		// An upstream OCR model is for page images: never sent a Word file.
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "markitdown" });
	});
});

describe("recording the reader, and refusing a fallback that leaves the deployment", () => {
	const MODELS_NOW = {
		data: [
			{ id: "mistral-ocr-4.1", kind: "ocr" },
			{ id: "markitdown", kind: "ocr", local: true },
		],
	};

	it("records the reader that read the document", async () => {
		gatewayGetMock.mockResolvedValue(MODELS_NOW);
		gatewayPostMock.mockResolvedValue(OCR_OK);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "mistral-ocr-4.1",
		});
		expect(answer).toMatchObject({ ok: true, readerModel: "mistral-ocr-4.1" });
		expect((answer as { readerFallback?: boolean }).readerFallback).toBeUndefined();
	});

	it("flags a fallback to the default reader, and names the reader that read it", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "mistral-ocr-4.1" });
		gatewayGetMock.mockResolvedValue(MODELS_NOW);
		gatewayPostMock.mockResolvedValue(OCR_OK);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "revoked-ocr",
		});
		expect(answer).toMatchObject({
			ok: true,
			readerModel: "mistral-ocr-4.1",
			readerFallback: true,
		});
		warn.mockRestore();
	});

	it("refuses, sending nothing, when the chosen local reader is gone and the default is remote", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "mistral-ocr-4.1" });
		gatewayGetMock.mockResolvedValue(MODELS_NOW);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "gone-local",
			readerLocal: true,
		});
		expect(answer).toMatchObject({ ok: false, kind: "refused", status: 403 });
		expect((answer as { reason: string }).reason).toMatch(/outside OCR service/);
		expect(gatewayPostMock).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("still falls back when the chosen local reader is gone but the default is local too", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "markitdown" });
		gatewayGetMock.mockResolvedValue(MODELS_NOW);
		gatewayPostMock.mockResolvedValue(OCR_OK);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "gone-local",
			readerLocal: true,
		});
		expect(answer).toMatchObject({ ok: true, readerModel: "markitdown", readerFallback: true });
		warn.mockRestore();
	});

	it("a remote reader that is gone still falls back to the default (only local is protected)", async () => {
		readConfigMock.mockResolvedValue({ extractorModel: "mistral-ocr-4.1" });
		gatewayGetMock.mockResolvedValue(MODELS_NOW);
		gatewayPostMock.mockResolvedValue(OCR_OK);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "gone-remote",
			readerLocal: false,
		});
		expect(answer).toMatchObject({ ok: true, readerFallback: true });
		warn.mockRestore();
	});
});

describe("direct OCR endpoint and a chosen reader", () => {
	beforeEach(() => {
		setEnvBaseUrl("https://api.mistral.ai/v1");
		setEnvModel("mistral-ocr-latest");
	});

	it("records a fallback when a gateway reader was chosen but the direct endpoint reads", async () => {
		fetchMock.mockResolvedValue(jsonResponse(200, OCR_OK));
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "docling",
			readerLocal: false,
		});
		expect(answer).toMatchObject({
			ok: true,
			readerFallback: true,
			readerModel: "mistral-ocr-latest",
		});
		warn.mockRestore();
	});

	it("refuses a local choice rather than sending the PDF to the direct endpoint", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "docling",
			readerLocal: true,
		});
		expect(answer).toMatchObject({ ok: false, kind: "refused", status: 403 });
		expect(fetchMock).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("no choice reads directly without a fallback flag", async () => {
		fetchMock.mockResolvedValue(jsonResponse(200, OCR_OK));
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
		});
		expect(answer.ok && answer.readerFallback).toBeFalsy();
	});

	it("a choice equal to CHAT_OCR_MODEL is no fallback", async () => {
		fetchMock.mockResolvedValue(jsonResponse(200, OCR_OK));
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			readerModel: "mistral-ocr-latest",
			readerLocal: true,
		});
		expect(answer.ok).toBe(true);
		expect(answer.ok && answer.readerFallback).toBeFalsy();
	});

	it("an Office file with a local choice is read by that reader, no fallback", async () => {
		gatewayGetMock.mockResolvedValue({
			data: [{ id: "docling", kind: "ocr", local: true }],
		});
		gatewayPostMock.mockResolvedValue(OCR_OK);
		const answer = await extractDocument({
			bytes: BYTES,
			mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			filename: "a.docx",
			token: "t",
			readerModel: "docling",
			readerLocal: true,
		});
		expect(answer).toMatchObject({ ok: true, readerModel: "docling" });
		expect(answer.ok && answer.readerFallback).toBeFalsy();
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ model: "docling" });
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("dataUri", () => {
	it("encodes an ArrayBuffer, a Buffer and a sliced view the same way", () => {
		const raw = new TextEncoder().encode("hello document");
		const expected = `data:application/pdf;base64,${Buffer.from("hello document").toString("base64")}`;
		expect(dataUri(raw.buffer.slice(0) as ArrayBuffer, "application/pdf")).toBe(expected);
		expect(dataUri(Buffer.from("hello document"), "application/pdf")).toBe(expected);
		const padded = new Uint8Array([9, 9, ...raw, 9]);
		expect(dataUri(padded.subarray(2, 2 + raw.length), "application/pdf")).toBe(expected);
	});
});

describe("what the reader's answer says about pages", () => {
	const pdfOptions = { bytes: BYTES, mime: "application/pdf", filename: "a.pdf", token: "t" };

	it("a Mistral-style answer is per page, with the real page numbers of a selection", async () => {
		setEnvModel("mistral-ocr");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "mistral-ocr", kind: "ocr" }] });
		gatewayPostMock.mockResolvedValue({
			pages: [
				{ index: 4, markdown: "five" },
				{ index: 5, markdown: "six" },
			],
			usage_info: { pages_processed: 2 },
		});
		const result = await extractDocument({ ...pdfOptions, pages: [5, 6] });
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ pages: [4, 5] });
		expect(result).toMatchObject({
			ok: true,
			pagesSelected: true,
			pageEntries: [
				{ page: 5, text: "five" },
				{ page: 6, text: "six" },
			],
		});
		expect(result).not.toHaveProperty("unpaged");
	});

	it("sends pages when the card says page_selection true or says nothing", async () => {
		for (const card of [
			{ id: "mistral-ocr", kind: "ocr", ocr: { page_selection: true } },
			{ id: "mistral-ocr", kind: "ocr", ocr: null },
			{ id: "mistral-ocr", kind: "ocr", ocr: {} },
			{ id: "mistral-ocr", kind: "ocr" },
		]) {
			setEnvModel("mistral-ocr");
			gatewayPostMock.mockReset();
			gatewayGetMock.mockResolvedValue({ data: [card] });
			gatewayPostMock.mockResolvedValue({ pages: [{ index: 4, markdown: "five" }] });
			await extractDocument({ ...pdfOptions, pages: [5] });
			expect(gatewayPostMock.mock.calls[0][2], JSON.stringify(card)).toMatchObject({ pages: [4] });
		}
	});

	it("reads the whole document when the card says page_selection false (Eden OCR)", async () => {
		setEnvModel("eden-ocr");
		gatewayGetMock.mockResolvedValue({
			data: [{ id: "eden-ocr", kind: "ocr", ocr: { page_selection: false } }],
		});
		expect(await readerSelectsPages("t", "eden-ocr", "application/pdf")).toBe(false);
		gatewayPostMock.mockResolvedValue({
			pages: [
				{ index: 0, markdown: "one" },
				{ index: 1, markdown: "two" },
				{ index: 2, markdown: "three" },
			],
			usage_info: { pages_processed: 3 },
		});
		// readerSelectsPages is what the caller asks first; extractDocument asks again.
		const result = await extractDocument({ ...pdfOptions, pages: [2] });
		expect(gatewayPostMock.mock.calls[0][2]).not.toHaveProperty("pages");
		expect(result).toMatchObject({
			ok: true,
			pageEntries: [
				{ page: 1, text: "one" },
				{ page: 2, text: "two" },
				{ page: 3, text: "three" },
			],
		});
		expect(result).not.toHaveProperty("pagesSelected");
	});

	it("retries once without pages when the gateway names pages_not_supported (stale card)", async () => {
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		setEnvModel("eden-ocr");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "eden-ocr", kind: "ocr" }] });
		gatewayPostMock
			.mockRejectedValueOnce(
				new GatewayCallFailed(400, "pages are not supported by this reader", "pages_not_supported")
			)
			.mockResolvedValueOnce({
				pages: [
					{ index: 0, markdown: "one" },
					{ index: 1, markdown: "two" },
				],
			});
		const result = await extractDocument({ ...pdfOptions, pages: [2] });
		expect(gatewayPostMock).toHaveBeenCalledTimes(2);
		expect(gatewayPostMock.mock.calls[0][2]).toMatchObject({ pages: [1] });
		expect(gatewayPostMock.mock.calls[1][2]).not.toHaveProperty("pages");
		expect(result).toMatchObject({ ok: true, pageEntries: [{ page: 1 }, { page: 2 }] });
		expect(result).not.toHaveProperty("pagesSelected");
	});

	it("does not retry any other 400", async () => {
		const { GatewayCallFailed } = await import("#lib/server/gatewayServer.ts");
		setEnvModel("mistral-ocr");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "mistral-ocr", kind: "ocr" }] });
		gatewayPostMock.mockRejectedValue(new GatewayCallFailed(400, "bad request", "invalid_request"));
		const result = await extractDocument({ ...pdfOptions, pages: [2] });
		expect(result).toMatchObject({ ok: false });
		// One call to this reader, however the failure is then handled (the local fallback is another model).
		expect(gatewayPostMock.mock.calls.filter((c) => c[2].model === "mistral-ocr")).toHaveLength(1);
	});

	it("Pystino's local reader answers one block with the real count in usage_info: unpaged", async () => {
		setEnvModel("markitdown");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "markitdown", kind: "ocr", local: true }] });
		gatewayPostMock.mockResolvedValue({
			pages: [{ index: 0, markdown: "the whole twelve pages" }],
			usage_info: { pages_processed: 12 },
		});
		const result = await extractDocument({ ...pdfOptions, pages: [3] });
		// The local reader ignores a selection, so none is sent.
		expect(gatewayPostMock.mock.calls[0][2]).not.toHaveProperty("pages");
		expect(result).toMatchObject({ ok: true, unpaged: true, pages: 12 });
		expect(result).not.toHaveProperty("pageEntries");
		expect(result).not.toHaveProperty("pagesSelected");
	});

	it("a one-page document read locally is page 1, not unpaged; an Office file (count 0) is unpaged", async () => {
		setEnvModel("markitdown");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "markitdown", kind: "ocr", local: true }] });
		gatewayPostMock.mockResolvedValue(OCR_OK);
		expect(await extractDocument(pdfOptions)).toMatchObject({
			pageEntries: [{ page: 1, text: "page one text" }],
		});
		gatewayPostMock.mockResolvedValue({
			pages: [{ index: 0, markdown: "doc text" }],
			usage_info: { pages_processed: 0 },
		});
		expect(await extractDocument(pdfOptions)).toMatchObject({ unpaged: true });
	});

	it("maps entries with no index to the pages of the selection sent, not to 1..n", async () => {
		setEnvModel("mistral-ocr");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "mistral-ocr", kind: "ocr" }] });
		gatewayPostMock.mockResolvedValue({
			pages: [{ markdown: "five" }, { markdown: "nine" }],
			usage_info: { pages_processed: 2 },
		});
		const result = await extractDocument({ ...pdfOptions, pages: [5, 9] });
		expect(result).toMatchObject({
			pageEntries: [
				{ page: 5, text: "five" },
				{ page: 9, text: "nine" },
			],
		});
	});

	it("sends an image as image_url, not document_url", async () => {
		setEnvModel("mistral-ocr");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "mistral-ocr", kind: "ocr" }] });
		gatewayPostMock.mockResolvedValue(OCR_OK);
		await extractDocument({ ...pdfOptions, mime: "image/png", filename: "a.png" });
		expect(gatewayPostMock.mock.calls[0][2].document).toMatchObject({ type: "image_url" });
		expect(gatewayPostMock.mock.calls[0][2].document.image_url).toMatch(/^data:image\/png;base64,/);
	});

	it("resolves the reader that would read, for a cache key", async () => {
		const { resolvedReader } = await import("./extractDocument");
		setEnvModel("env-reader");
		expect(await resolvedReader({ token: "t", mime: "application/pdf" })).toBe("env-reader");
	});
});

describe("a read the caller gives up", () => {
	const read = (signal: AbortSignal) =>
		extractDocument({
			bytes: BYTES,
			mime: "application/pdf",
			filename: "a.pdf",
			token: "t",
			signal,
		});
	const untilAborted = (signal: AbortSignal) =>
		new Promise<never>((_, reject) =>
			signal.addEventListener("abort", () => reject(signal.reason), { once: true })
		);

	it("ends the gateway call and asks no other reader", async () => {
		setEnvModel("remote-ocr");
		gatewayGetMock.mockResolvedValue({ data: [{ id: "local", kind: "ocr", local: true }] });
		gatewayPostMock.mockImplementation((_t, _p, _b, options: { signal: AbortSignal }) =>
			untilAborted(options.signal)
		);
		const given = new AbortController();
		const result = read(given.signal);
		await vi.waitFor(() => expect(gatewayPostMock).toHaveBeenCalled());
		given.abort();
		await expect(result).rejects.toBe(given.signal.reason);
		expect(gatewayPostMock).toHaveBeenCalledTimes(1);
	});

	it("ends the call to a direct endpoint", async () => {
		setEnvBaseUrl("https://ocr.example/v1");
		setEnvModel("direct-ocr");
		fetchMock.mockImplementation((_url, init: RequestInit) =>
			untilAborted(init.signal as AbortSignal)
		);
		const given = new AbortController();
		const result = read(given.signal);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
		given.abort();
		await expect(result).rejects.toBe(given.signal.reason);
	});
});
