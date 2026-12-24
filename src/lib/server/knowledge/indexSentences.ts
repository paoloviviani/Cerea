/**
 * The sentences the extraction and indexing code writes on a failed document. They live here so
 * that the writers and `indexErrorForApi`, which passes only these to an app, cannot drift apart.
 * No imports: the writers are many.
 */
export const INDEX_SENTENCES = {
	interrupted: "This was interrupted before it finished. Add it again or reindex.",
	unprepared: "Could not be prepared for search.",
	noText: "The document has no text and no file to read.",
	removed: "The document was removed before it was ready for search.",
	deleted: "The document was deleted before it was ready for search.",
	baseWithoutModel:
		"This knowledge base has no search model set. Choose one, or ask an administrator.",
	conversation: "Indexing this conversation failed.",
	legacyUnreadable:
		"The text of this file could not be found. Read it again, or remove it and add it once more.",
	embeddingSkipped: "The embedding response skipped an input.",
	embeddingFailed: "The embedding call could not be made.",
	noSignIn: "The document cannot be read because your sign-in is incomplete. Sign out and back in.",
	noReader:
		"No document reader is set up yet, so PDFs and Office files cannot be read. An administrator can pick one on the Knowledge screen.",
	localReaderGone:
		"The local reader chosen for this document is not available to you, and the default reader would send it to an outside OCR service. Choose another reader, or ask an administrator for access.",
	readerUnreachable:
		"The document reader could not be reached, so the file was stored without text.",
	quotaReader: "The file was stored without text because your usage quota is used up.",
	localFoundNothing:
		"The local reader found no text in this document. It may be empty, or hold only images or drawings.",
	endpointFoundNothing:
		"The configured OCR endpoint returned no text for this document — it may be blank, corrupted, or a file the endpoint could not parse.",
	needsOcr:
		"This document has no readable text. A scan needs an OCR model — this deployment's own reader reads text layers only.",
} as const;

export const FORMAT_LABELS = {
	word: "Word documents",
	sheet: "spreadsheets",
	slides: "presentations",
	book: "e-books",
	other: "this kind of document",
} as const;

/** Why the local reader did not step in after a reader refused (`closedToYou`). */
export const NO_STAND_IN = {
	none: "There is no local reader to fall back to",
	failed: "The local reader could not read it either",
} as const;

export const noLocalReaderSentence = (label: string) =>
	`No reader for ${label} is configured: this deployment has no local document reader, and an OCR model cannot read them. An administrator needs to enable the local reader on the Knowledge screen.`;
export const readerTimeoutSentence = (model: string, seconds: number | string) =>
	`The document reader ${model} took longer than ${seconds}s, so the file was stored without text. An administrator can raise CHAT_OCR_TIMEOUT_MS for large documents.`;
export const readerRateLimitedSentence = (model: string) =>
	`The document reader ${model} is rate-limited by its provider.`;
export const readerDownSentence = (model: string, status: number | string) =>
	`The document reader ${model} is unavailable right now — its provider answered ${status}.`;
export const readerClosedSentence = (model: string) =>
	`The document reader ${model} isn't available to your groups.`;
export const closedToYouSentence = (reason: string, why: string) =>
	`${reason} ${why}, so the file was stored without text. An administrator can enable the local reader or grant access to the model.`;
export const emptyOcrSentence = (model: string) =>
	`The OCR model ${model} returned no text for this document. Try again, or pick another reader on the Knowledge screen.`;
export const withheldSentence = (rule: string, pipeline?: string) =>
	`Withheld by the privacy rule '${rule}'${pipeline ? ` (pipeline '${pipeline}')` : ""}.`;
export const directPdfOnlySentence = (filename: string, type: string) =>
	`This deployment's OCR endpoint reads PDFs only; "${filename}" is ${type}, which needs a gateway reader instead.`;
export const directTooLargeSentence = (megabytes: number | string) =>
	`This document is too large to send directly to the configured OCR endpoint (limit ${megabytes} MB). Use a smaller file, or ask an administrator to configure a gateway reader instead.`;
export const notTextSentence = (name: string, refusal: string) =>
	`${name} is not text and cannot be made searchable. ${refusal}`;
