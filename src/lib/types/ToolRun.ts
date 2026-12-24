import type { ObjectId } from "mongodb";
import type { OwnerKey } from "./OwnerKey";
import type { Timestamps } from "./Timestamps";

export type ToolRunKind = "transcription" | "extraction";

/**
 * What one run of a tool was asked for, and so what a stored result answers: the model (for a
 * transcription) or the reader (for an extraction) as the user picked it ("" for the deployment
 * default), the language, and the page range as written ("" for all).
 */
export interface ToolRunOptions {
	model: string;
	language: string;
	pages: string;
}

/** One stored result of an entry: the text and its facts are in a blob; this is the index. */
export interface ToolRunResultRow {
	/** Hash of the options: one result per (model/reader, language, pages). */
	key: string;
	options: ToolRunOptions;
	/** The model or reader that actually produced the text, when known. */
	producedBy?: string;
	chars: number;
	createdAt: Date;
}

/**
 * One entry of a user's Tools history (Transcription or Document extraction): the file they
 * uploaded and the results read from it, kept until they delete the entry, like a chat's
 * attachments are kept until the chat is deleted.
 *
 * The row is the index. Every byte (the file, each result as JSON) is in the chat's blob store
 * under the owner key `tool:<id>` (`metadata.conversation`), the key shape the orphan sweep checks
 * against this collection. Deleting the entry, the account or (on the sweep) finding either side
 * missing removes the other.
 */
export interface ToolRun extends Timestamps {
	_id: ObjectId;
	userId: OwnerKey;
	tool: ToolRunKind;
	name: string;
	mime: string;
	size: number;
	sha256: string;
	results: ToolRunResultRow[];
	/** The results being made now, by key: see `claimToolResult`. */
	running?: Record<string, { token: string; at: Date }>;
}

/** What the API shows of an entry. */
export interface ToolRunView {
	id: string;
	tool: ToolRunKind;
	name: string;
	mime: string;
	size: number;
	createdAt: string;
	updatedAt: string;
	/** The model or reader of the latest result. */
	producedBy?: string;
	results: {
		key: string;
		options: ToolRunOptions;
		producedBy?: string;
		chars: number;
		createdAt: string;
	}[];
}
