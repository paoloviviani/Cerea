import {
	KNOWLEDGE_REFUSED_MESSAGE,
	KNOWLEDGE_UTF16_MESSAGE,
} from "#lib/server/files/knowledgeRefusals.ts";
import {
	closedToYouSentence,
	directPdfOnlySentence,
	directTooLargeSentence,
	emptyOcrSentence,
	FORMAT_LABELS,
	INDEX_SENTENCES,
	NO_STAND_IN,
	noLocalReaderSentence,
	notTextSentence,
	readerClosedSentence,
	readerDownSentence,
	readerRateLimitedSentence,
	readerTimeoutSentence,
	withheldSentence,
} from "./indexSentences.ts";
import { tooWideMessage } from "./mrl.ts";
/**
 * What a failed document shows. The stored error is whatever the indexing run
 * met, kept as it was then. A quota refusal arrives in the gateway's own
 * wording ("Quota exceeded. global per user limit of 0.500000000000 cost per
 * month exceeded (current 0.500225765)"), which the user should never read: it
 * becomes one plain sentence in the past tense, since the limit may have
 * changed or reset since. Applied when the error is shown, so rows stored
 * before this existed read the same way.
 */
const QUOTA = /^(\d{3}\s+)?Quota exceeded\./i;
const QUOTA_SENTENCE =
	"Not searchable yet: the usage allowance had run out when this was prepared. Reindex to try again.";

export function indexErrorForUser(stored: string | null | undefined): string | null {
	if (!stored) return null;
	if (QUOTA.test(stored.trim())) {
		return QUOTA_SENTENCE;
	}
	return stored;
}

/** What an app is shown when the stored error is not one of Cerea's sentences. */
export const UNKNOWN_INDEX_ERROR =
	"This document could not be prepared for search. Try again, or ask an administrator.";

// What may stand in a sentence's gaps.
const MODEL = "[^\\s\"']{1,200}";
const NUMBER = "\\d{1,9}";
const NAME = "[^\\n'/:]{1,100}";

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A sentence as a pattern, each gap (`«0»`, `«1»`) filled by its own. */
function pattern(sentence: string, ...gaps: string[]): string {
	return escaped(sentence).replace(/«([01])»/g, (_, index) => gaps[Number(index)]);
}

const [A, B] = ["«0»", "«1»"];

const CLOSED_READER = pattern(readerClosedSentence(A), MODEL);

const PATTERNS = [
	...[...Object.values(INDEX_SENTENCES), QUOTA_SENTENCE].map((sentence) => escaped(sentence)),
	...Object.values(FORMAT_LABELS).map((label) => escaped(noLocalReaderSentence(label))),
	CLOSED_READER,
	...Object.values(NO_STAND_IN).map((why) => pattern(closedToYouSentence(A, why), CLOSED_READER)),
	pattern(readerTimeoutSentence(A, B), MODEL, NUMBER),
	pattern(readerRateLimitedSentence(A), MODEL),
	pattern(readerDownSentence(A, B), MODEL, NUMBER),
	pattern(emptyOcrSentence(A), MODEL),
	pattern(withheldSentence(A), NAME),
	pattern(withheldSentence(A, B), NAME, NAME),
	pattern(directTooLargeSentence(A), NUMBER),
	// The width, the widths the store indexes, and the model.
	pattern(tooWideMessage(7, [7], A), '[^\\s"]{0,200}')
		.replace("returns 7 ", `returns ${NUMBER} `)
		.replace("indexes 7\\.", "indexes [\\d, ]{1,100}\\."),
	// What the gateway's client says when the gateway itself said nothing.
	`The gateway answered ${NUMBER}\\.`,
	`The gateway did not answer within ${NUMBER}s\\.`,
	escaped("The service behind this is not set up."),
];

const KNOWN = new RegExp(`^(?:${PATTERNS.join("|")})$`);

/** The two sentences that name the document's own file, matched with that name and no other. */
function namesTheFile(shown: string, filename: string | null | undefined): boolean {
	const refusals = [KNOWLEDGE_REFUSED_MESSAGE, KNOWLEDGE_UTF16_MESSAGE];
	if (refusals.some((refusal) => shown === notTextSentence(filename ?? "This file", refusal))) {
		return true;
	}
	const gap = pattern(
		directPdfOnlySentence(filename ?? "document", A),
		"(?:not a recognized document type|[\\w.+/-]{1,100})"
	);
	return new RegExp(`^${gap}$`).test(shown);
}

/**
 * `indexErrorForUser` for the public API: only a whole sentence of Cerea's own passes. Anything
 * else (a gateway's, a reader's or a provider's words) becomes one general sentence.
 */
export function indexErrorForApi(
	stored: string | null | undefined,
	filename?: string | null
): string | null {
	const shown = indexErrorForUser(stored);
	if (!shown) return null;
	return KNOWN.test(shown) || namesTheFile(shown, filename) ? shown : UNKNOWN_INDEX_ERROR;
}
