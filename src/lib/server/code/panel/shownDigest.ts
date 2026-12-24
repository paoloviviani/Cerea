/**
 * What an accept of an agent's ask is bound to (`/api/v3/agents/approvals`): a hash of the ask's
 * own content, keys in a fixed order. An id says which ask, not what it asks: an engine may use
 * one again for something else. The list carries it in each action, and the web interface's stream
 * beside each card it draws.
 */
import { createHash } from "node:crypto";
import type { PermissionRequest, Question } from "#lib/types/machineProtocol.ts";

const digest = (content: unknown) =>
	createHash("sha256")
		.update(
			JSON.stringify(content, (_key, value) =>
				value && typeof value === "object" && !Array.isArray(value)
					? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
					: value
			)
		)
		.digest("base64url");

/** Everything of a tool ask that the user decides on: what it does and what the item says of it. */
export const permissionDigest = (request: PermissionRequest) => {
	// `reviewNote` is Cerea's own addition (`withReviewNote`), not a field the computer sends.
	const { tool, class: kind, metadata, patterns, always, reviewNote } = request;
	return digest({
		tool,
		class: kind,
		metadata,
		patterns,
		always,
		reviewNote,
		readOnly: request.readOnly === true,
		// A computer may send one that is not there as null or leave it out.
		secretKey: request.secretKey ?? undefined,
		secretFile: request.secretFile ?? undefined,
	});
};

export const questionsDigest = (questions: Question[]) => digest(questions);
