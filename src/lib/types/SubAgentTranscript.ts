import type { ObjectId } from "mongodb";
import type { Conversation } from "./Conversation";
import type { Message } from "./Message";
import type { SubAgentStatus } from "./MessageUpdate";
import type { Timestamps } from "./Timestamps";

/** How one call of a sub-agent went; `pending` has no result yet (it is waiting, or it was cut off). */
export type TranscriptOutcome = "ok" | "error" | "refused" | "pending";

/**
 * One line of a sub-agent's transcript. `asked`: what it was asked; `wrote`: what it wrote;
 * `note`: what the loop itself told it (or, with `failed`, why the run ended without an answer).
 * `dropped` marks text left out to keep the record small. Every text is redacted and is data:
 * a result comes from outside and is only ever shown as plain text.
 */
export type TranscriptEntry =
	| { kind: "asked" | "wrote" | "note"; text: string; failed?: true; dropped?: true }
	| {
			kind: "call";
			id: string;
			tool: string;
			/** `tool` is one of Cerea's own, not a connector's of the same name. */
			builtin?: true;
			/** What it did, short and readable, as the card's step list names it. */
			label: string;
			args: string;
			outcome: TranscriptOutcome;
			/** The result, or for a failed or refused call the reason. */
			result?: string;
			dropped?: true;
	  };

/**
 * What a `delegate` or `research` call did: one row per call, kept as long as the conversation
 * (no TTL), like a background task's thread (ADR 0143). No user or session id: who may read it
 * is who owns the conversation.
 */
export interface SubAgentTranscript extends Timestamps {
	_id: ObjectId;
	conversationId: Conversation["_id"];
	messageId: Message["id"];
	/** The delegate or research call's uuid: the same as its card's. */
	uuid: string;
	title: string;
	model: string;
	preset?: "research";
	status: SubAgentStatus;
	entries: TranscriptEntry[];
	/** Some text was left out to keep the row small. */
	truncated?: boolean;
}

/** What the owner's side pane reads. */
export type SubAgentTranscriptView = Omit<SubAgentTranscript, "_id" | "conversationId">;
