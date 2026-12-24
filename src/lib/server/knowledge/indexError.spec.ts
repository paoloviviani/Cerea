import { describe, expect, it } from "vitest";
import { indexErrorForApi, indexErrorForUser, UNKNOWN_INDEX_ERROR } from "./indexError";
import * as sentences from "./indexSentences";
import { tooWideMessage } from "./mrl";
import { refusalMessage } from "#lib/server/files/knowledgeUpload.ts";

describe("indexErrorForUser", () => {
	it("turns a gateway quota refusal into one plain sentence", () => {
		const raw =
			"Quota exceeded. global per user limit of 0.500000000000 cost per month exceeded (current 0.500225765)";
		const shown = indexErrorForUser(raw);
		expect(shown).toMatch(/^Not searchable yet: the usage allowance had run out/);
		expect(shown).not.toMatch(/0\.5000|cost per month|current/);
		expect(indexErrorForUser(`429 ${raw}`)).toBe(shown);
	});

	it("leaves other errors and empty values as they are", () => {
		expect(indexErrorForUser("Indexing failed.")).toBe("Indexing failed.");
		expect(indexErrorForUser("")).toBeNull();
		expect(indexErrorForUser(null)).toBeNull();
	});
});

describe("indexErrorForApi", () => {
	const reason = sentences.readerClosedSentence("org/reader-8b:free");

	it("passes Cerea's own sentences as they are written", () => {
		const own = [
			...Object.values(sentences.INDEX_SENTENCES),
			...Object.values(sentences.FORMAT_LABELS).map(sentences.noLocalReaderSentence),
			reason,
			...Object.values(sentences.NO_STAND_IN).map((why) =>
				sentences.closedToYouSentence(reason, why)
			),
			sentences.readerTimeoutSentence("org/reader", 180),
			sentences.readerRateLimitedSentence("org/reader"),
			sentences.readerDownSentence("org/reader", 503),
			sentences.emptyOcrSentence("org/reader"),
			sentences.withheldSentence("No health data"),
			sentences.withheldSentence("No health data", "Default"),
			sentences.directTooLargeSentence(10),
			tooWideMessage(4096, [384, 768, 3072], "org/embed"),
			"The gateway answered 502.",
		];
		for (const sentence of own) expect(indexErrorForApi(sentence)).toBe(sentence);
		expect(indexErrorForApi("Quota exceeded. limit")).toMatch(/^Not searchable yet/);
		expect(indexErrorForApi("")).toBeNull();
		expect(indexErrorForApi(undefined)).toBeNull();
	});

	it("names the document's own file and no other", () => {
		const bytes = Buffer.from([0, 1, 2]);
		const notText = sentences.notTextSentence("photo (1).bin", refusalMessage(bytes));
		const pdfOnly = sentences.directPdfOnlySentence("a.docx", "application/msword");
		expect(indexErrorForApi(notText, "photo (1).bin")).toBe(notText);
		expect(indexErrorForApi(pdfOnly, "a.docx")).toBe(pdfOnly);
		expect(indexErrorForApi(notText, "other.bin")).toBe(UNKNOWN_INDEX_ERROR);
		expect(indexErrorForApi(pdfOnly, "b.docx")).toBe(UNKNOWN_INDEX_ERROR);
	});

	it("replaces anything else, also beside or inside one of its own", () => {
		const raw = "connect ECONNREFUSED 10.0.0.5:8000 (http://ocr.internal:8000/v1)";
		for (const stored of [
			raw,
			`${sentences.INDEX_SENTENCES.unprepared} ${raw}`,
			`${raw}\n${sentences.INDEX_SENTENCES.unprepared}`,
			sentences.closedToYouSentence(raw, sentences.NO_STAND_IN.none),
			sentences.readerDownSentence(raw, 503),
		]) {
			expect(indexErrorForApi(stored)).toBe(UNKNOWN_INDEX_ERROR);
		}
	});
});
