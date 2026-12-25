import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import type { Message } from "#lib/types/Message.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { pathTo } from "#lib/server/artifactEdits/branch.ts";
import { artifactFileName, collectArtifacts, type ArtifactKind } from "#lib/utils/artifacts.ts";
import { versionWriteFor } from "#lib/utils/turnVersions.ts";
import { turnLockKey, withTurnLock } from "#lib/server/execution/turnRows.ts";
import { lockForAssistantTurn } from "#lib/server/documents/live/turnLock.ts";
import { withArtifactEdits } from "#lib/server/artifactEdits/rows.ts";
import { artifactLockTarget } from "#lib/server/artifactEdits/lockTarget.ts";
import { nameOldPictures, placePictures } from "#lib/server/artifactEdits/placePictures.ts";
import { ARTIFACT_TOOL_GUIDANCE } from "../artifacts";
import { markUntrustedResult } from "../untrusted";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";

export const ARTIFACT_TOOL_NAME = "artifact";

const ARTIFACT_TYPES = [
	"html",
	"react",
	"svg",
	"mermaid",
	"markdown",
	"code",
	"table",
	"slides",
] as const;
type ArtifactType = (typeof ARTIFACT_TYPES)[number];

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_IDENTIFIER_CHARS = 64;
const MAX_TITLE_CHARS = 200;

export const artifactToolDefinition = {
	type: "function" as const,
	function: {
		name: ARTIFACT_TOOL_NAME,
		description: "Create or edit a live artifact in the side panel. " + ARTIFACT_TOOL_GUIDANCE,
		parameters: {
			type: "object",
			properties: {
				command: {
					type: "string",
					enum: ["create", "update", "rewrite", "read"],
					description:
						"create makes a new artifact (identifier must be new); update edits the latest version with an exact old_str/new_str pair; rewrite replaces the whole content (same identifier); read returns the content of a version.",
				},
				identifier: {
					type: "string",
					description:
						"Kebab-case id for the artifact, BYTE-IDENTICAL across every version (e.g. signup-form). A new identifier only for a genuinely different artifact.",
				},
				type: {
					type: "string",
					enum: [...ARTIFACT_TYPES],
					description: "Required for create.",
				},
				language: {
					type: "string",
					description: 'For type "code" only: the programming language (e.g. python, typescript).',
				},
				title: {
					type: "string",
					description:
						"Short human-readable title, no markup. Required for create; on update/rewrite it renames the artifact.",
				},
				content: {
					type: "string",
					description:
						"The complete artifact content for create/rewrite, never truncated. Never wrap it in a markdown code fence, and never repeat it elsewhere in your reply. In markdown, ![alt](name) places a picture file of this chat (attached or made; never a web address); keep ![alt](cerea-file:HASH) references exactly, and name the file again to show its newer version.",
				},
				old_str: {
					type: "string",
					description:
						"For update: exact text from the latest version to replace. Must occur EXACTLY once — copy it verbatim, including whitespace and indentation. If you cannot, use rewrite with the full content instead.",
				},
				new_str: {
					type: "string",
					description: "For update: the replacement text.",
				},
				version: {
					type: "integer",
					description: "For read: the version number (default: the current version).",
				},
				offset: {
					type: "integer",
					description:
						"For read: the character to start at, to continue a result that was cut off (default 0).",
				},
			},
			required: ["command"],
		},
	},
};

const baseArgsSchema = z.object({
	command: z.enum(["create", "update", "rewrite", "read"]),
	identifier: z.string().optional(),
	type: z.string().optional(),
	language: z.string().optional(),
	title: z.string().optional(),
	content: z.string().optional(),
	old_str: z.string().optional(),
	new_str: z.string().optional(),
	version: z.number().int().optional(),
	offset: z.number().int().optional(),
});

export type ArtifactArgs = z.infer<typeof baseArgsSchema>;

export type ResolvedArtifactOp =
	| { ok: true; block: string; resultText: string; version: number; identifier: string }
	| { ok: false; error: string };

type HistoryMessage = Pick<Message, "id" | "from" | "content" | "oneVersionPerTurn">;

/** The most one read returns; the rest is fetched with `offset`. */
export const MAX_READ_CHARS = 40_000;

export type ReadArtifactResult = { ok: true; text: string } | { ok: false; error: string };

/**
 * `read`: the content of one version of an artifact of this conversation. A version the
 * owner deleted is reported as deleted, never returned. Text is cut at MAX_READ_CHARS with a
 * note saying where to continue.
 */
export function readArtifact(
	history: HistoryMessage[],
	pruned: ReadonlySet<string>,
	args: Pick<ArtifactArgs, "identifier" | "version" | "offset">
): ReadArtifactResult {
	const identifierError = invalidIdentifier(args.identifier);
	if (identifierError)
		return { ok: false, error: `${identifierError}. Retry with a corrected identifier.` };
	const identifier = args.identifier as string;
	const registry = collectArtifacts(
		history.filter((m) => m.from === "assistant"),
		undefined,
		pruned
	);
	const artifact = registry.artifacts.get(identifier);
	if (!artifact || artifact.versions.length === 0) {
		const known = [...registry.artifacts.keys()];
		return {
			ok: false,
			error:
				`Artifact "${identifier}" does not exist in this conversation.` +
				(known.length > 0 ? ` Known identifiers: ${known.join(", ")}.` : ""),
		};
	}
	const latest = artifact.versions.length;
	const number = args.version ?? latest;
	if (!Number.isInteger(number) || number < 1 || number > latest) {
		return {
			ok: false,
			error: `Artifact "${identifier}" has versions 1 to ${latest}; there is no v${number}.`,
		};
	}
	const version = artifact.versions[number - 1];
	if (version.deleted) {
		return {
			ok: false,
			error: `v${number} of artifact "${identifier}" was deleted by the user and cannot be read.${
				artifact.versions[latest - 1].deleted ? "" : ` The current version is v${latest}.`
			}`,
		};
	}
	const offset = Math.max(0, args.offset ?? 0);
	const total = version.content.length;
	if (offset > 0 && offset >= total) {
		return { ok: false, error: `offset ${offset} is past the end (${total} characters).` };
	}
	const slice = version.content.slice(offset, offset + MAX_READ_CHARS);
	const end = offset + slice.length;
	const header =
		`artifact "${identifier}" "${version.title}" (${version.type}) v${number} of ${latest}` +
		(number === latest ? " (current)" : "") +
		`, characters ${offset}-${end} of ${total}`;
	const note =
		end < total
			? `\n[Truncated: ${total - end} more characters. Call read again with offset ${end} to continue.]`
			: "";
	return { ok: true, text: markUntrustedResult("artifact", `${header}\n${slice}${note}`) };
}

function invalidIdentifier(value: unknown): string | null {
	if (typeof value !== "string" || value.length === 0)
		return "identifier must be a non-empty string";
	if (value.length > MAX_IDENTIFIER_CHARS)
		return `identifier must be at most ${MAX_IDENTIFIER_CHARS} characters`;
	if (!IDENTIFIER_RE.test(value))
		return "identifier must start with a letter or digit and contain only letters, digits, ., _, - (e.g. signup-form)";
	return null;
}

function invalidTitle(value: unknown, required: boolean): string | null {
	if (value === undefined) return required ? "title is required for create" : null;
	if (typeof value !== "string" || value.trim().length === 0)
		return "title must be a non-empty string";
	if (value.length > MAX_TITLE_CHARS) return `title must be at most ${MAX_TITLE_CHARS} characters`;
	if (value.includes('"') || value.includes("<") || value.includes(">"))
		return "title must not contain '\"', '<' or '>'";
	return null;
}

function escapeAttr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function countOccurrences(haystack: string, needle: string): number {
	if (needle.length === 0) return 0;
	let count = 0;
	let from = 0;
	for (;;) {
		const idx = haystack.indexOf(needle, from);
		if (idx === -1) return count;
		count += 1;
		from = idx + needle.length;
	}
}

/**
 * Pure core of the tool: validate one call against the conversation's artifact
 * history and build the canonical inline block to append to the assistant
 * message's content. `history` is the earlier assistant messages (think
 * already stripped by the shared parser) plus, for later rounds of the same
 * turn, the blocks this turn already appended — in order.
 *
 * The same sink serves the follow-up MCP `ui://` / `text/html` slice: an
 * embedded resource becomes a `{command: "create"...}`-equivalent here (type
 * html, identifier from the URI, title from the resource or tool name) and is
 * appended the same way, through the same validation.
 */
export function resolveArtifactOp(
	history: HistoryMessage[],
	args: ArtifactArgs,
	/** The assistant message this call writes into: its earlier writes to an artifact are its version. */
	turnId?: string
): ResolvedArtifactOp {
	const identifierError = invalidIdentifier(args.identifier);
	if (identifierError) {
		return { ok: false, error: `${identifierError}. Retry with a corrected identifier.` };
	}
	const identifier = args.identifier as string;

	const registry = collectArtifacts(history.filter((m) => m.from === "assistant"));
	const existing = registry.artifacts.get(identifier);
	const latest = existing?.versions.at(-1);
	// All of one answer's writes to an artifact are one version (ADR 0135): a further write
	// of this answer is the version it already made, not the next number.
	const inTurn =
		latest !== undefined &&
		versionWriteFor({ turnId: latest.messageId, oneVersionPerTurn: true }, { turnId }) ===
			"update-in-turn";
	const nextVersion = inTurn ? (latest?.version ?? 1) : (existing?.versions.length ?? 0) + 1;

	if (args.command === "create") {
		if (existing) {
			return {
				ok: false,
				error: `Artifact "${identifier}" already exists (v${existing.versions.length}). Use rewrite to replace it or update for a targeted edit, keeping the identifier byte-identical.`,
			};
		}
		const titleError = invalidTitle(args.title, true);
		if (titleError) return { ok: false, error: `${titleError}. Retry with a corrected call.` };
		if (
			typeof args.type !== "string" ||
			!(ARTIFACT_TYPES as readonly string[]).includes(args.type)
		) {
			return {
				ok: false,
				error: `type must be one of ${ARTIFACT_TYPES.join("|")}. Retry with a corrected call.`,
			};
		}
		if (typeof args.content !== "string" || args.content.length === 0) {
			return {
				ok: false,
				error: "content must be a non-empty string. Retry with the full content.",
			};
		}
		if (args.content.includes("</artifact>")) {
			return {
				ok: false,
				error:
					"content must not contain a literal </artifact>. Rephrase or drop that sequence and retry.",
			};
		}
		const type = args.type as ArtifactType;
		const language =
			typeof args.language === "string" && args.language.trim().length > 0
				? args.language.trim()
				: undefined;
		const block =
			`<artifact identifier="${escapeAttr(identifier)}" type="${type}" title="${escapeAttr(args.title as string)}"` +
			(language && type === "code" ? ` language="${escapeAttr(language)}"` : "") +
			`>${args.content}</artifact>`;
		return {
			ok: true,
			block,
			resultText: `created ${identifier} v${nextVersion} (${type})`,
			version: nextVersion,
			identifier,
		};
	}

	if (args.command === "rewrite") {
		if (!existing || !latest) {
			return {
				ok: false,
				error: `Artifact "${identifier}" does not exist yet. Use create to make it.`,
			};
		}
		const titleError = invalidTitle(args.title, false);
		if (titleError) return { ok: false, error: `${titleError}. Retry with a corrected call.` };
		if (typeof args.content !== "string" || args.content.length === 0) {
			return {
				ok: false,
				error: "content must be a non-empty string. Retry with the full content.",
			};
		}
		if (args.content.includes("</artifact>")) {
			return {
				ok: false,
				error:
					"content must not contain a literal </artifact>. Rephrase or drop that sequence and retry.",
			};
		}
		const title = (args.title as string | undefined) ?? latest.title;
		const kind: ArtifactKind = latest.type;
		const language = latest.language;
		const block =
			`<artifact identifier="${escapeAttr(existing.identifier)}" type="${kind}" title="${escapeAttr(title)}"` +
			(language && kind === "code" ? ` language="${escapeAttr(language)}"` : "") +
			`>${args.content}</artifact>`;
		return {
			ok: true,
			block,
			resultText: `rewrote ${existing.identifier} → v${nextVersion}${inTurn ? " (this reply's version)" : ""}`,
			version: nextVersion,
			identifier: existing.identifier,
		};
	}

	// update
	if (!existing || !latest) {
		return {
			ok: false,
			error: `Artifact "${identifier}" does not exist yet. Use create to make it.`,
		};
	}
	const titleError = invalidTitle(args.title, false);
	if (titleError) return { ok: false, error: `${titleError}. Retry with a corrected call.` };
	if (typeof args.old_str !== "string" || args.old_str.length === 0) {
		return {
			ok: false,
			error:
				"old_str must be a non-empty string copied verbatim from the latest version, or use rewrite with the full content.",
		};
	}
	if (typeof args.new_str !== "string") {
		return { ok: false, error: "new_str is required for update. Retry with a corrected call." };
	}
	if (args.new_str.includes("</artifact>")) {
		return {
			ok: false,
			error:
				"new_str must not contain a literal </artifact>. Rephrase or drop that sequence and retry.",
		};
	}
	const matches = countOccurrences(latest.content, args.old_str);
	if (matches !== 1) {
		return {
			ok: false,
			error:
				`old_str occurs ${matches} times in the latest version (v${latest.version}); it must occur exactly once. ` +
				"Copy old_str verbatim from the latest version, make it longer so it is unique, or use rewrite with the full content.",
		};
	}
	const titleAttr = typeof args.title === "string" ? ` title="${escapeAttr(args.title)}"` : "";
	const block =
		`<artifact identifier="${escapeAttr(existing.identifier)}" type="update"${titleAttr}>` +
		`<old_str>${args.old_str}</old_str><new_str>${args.new_str}</new_str></artifact>`;
	return {
		ok: true,
		block,
		resultText: `updated ${existing.identifier} → v${nextVersion}${inTurn ? " (this reply's version)" : ""}`,
		version: nextVersion,
		identifier: existing.identifier,
	};
}

/**
 * The conversation's artifact history as the tool sees it: the earlier assistant messages (with
 * the owner's edits) plus the blocks this turn already appended, and the versions the owner
 * deleted. Shared with the knowledge-file tool, which stores an artifact's latest version.
 */
export async function artifactHistory(
	ctx: BuiltinToolContext,
	turnBlocks: readonly string[]
): Promise<{ history: HistoryMessage[]; pruned: ReadonlySet<string> }> {
	let history: HistoryMessage[] = [];
	let pruned: ReadonlySet<string> = new Set();
	if (ctx.conversationId) {
		const conv = await collections.conversations.findOne(
			{ _id: ctx.conversationId },
			{ projection: { messages: 1, prunedArtifactVersions: 1 } }
		);
		pruned = new Set(conv?.prunedArtifactVersions ?? []);
		const stored = (await withArtifactEdits(
			ctx.conversationId,
			conv?.messages ?? []
		)) as HistoryMessage[];
		// Only the branch this turn answers on has the versions the user sees.
		const branch = (ctx.messageId ? pathTo(stored, ctx.messageId) : undefined) ?? stored;
		// The message this turn writes into may already be stored with
		// this turn's earlier blocks in it; those come from `turnBlocks`
		// below instead, so they are counted once, and in order.
		history = branch.filter((m) => m?.from === "assistant" && m.id !== ctx.messageId);
	}
	if (turnBlocks.length > 0) {
		history = [
			...history,
			{
				id: ctx.messageId ?? "current-turn",
				from: "assistant" as const,
				content: turnBlocks.join("\n\n"),
				oneVersionPerTurn: true as const,
			},
		];
	}
	return { history, pruned };
}

/**
 * The latest version of an artifact of this conversation as a file: its natural name and its
 * text. A deleted latest version is refused, never returned.
 */
export async function latestArtifactAsFile(
	ctx: BuiltinToolContext,
	turnBlocks: readonly string[],
	identifier: string
): Promise<{ ok: true; name: string; content: string } | { ok: false; error: string }> {
	if (!ctx.conversationId)
		return { ok: false, error: "There is no conversation to take an artifact from." };
	const { history, pruned } = await artifactHistory(ctx, turnBlocks);
	const registry = collectArtifacts(
		history.filter((m) => m.from === "assistant"),
		undefined,
		pruned
	);
	const latest = registry.artifacts.get(identifier)?.versions.at(-1);
	if (!latest) {
		const known = [...registry.artifacts.keys()];
		return {
			ok: false,
			error:
				`There is no artifact "${identifier}" in this conversation.` +
				(known.length > 0 ? ` Known identifiers: ${known.join(", ")}.` : ""),
		};
	}
	if (latest.deleted) {
		return {
			ok: false,
			error: `The latest version of artifact "${identifier}" was deleted by the user.`,
		};
	}
	const extension = /\.([A-Za-z0-9]+)$/.exec(artifactFileName(latest))?.[1] ?? "txt";
	return { ok: true, name: `${latest.title}.${extension}`, content: latest.content };
}

/**
 * The `artifact` builtin: one tool with `command` create/update/rewrite.
 *
 * Execution writes a canonical inline block into the assistant message's
 * content — via a Stream `extraUpdate`, the least invasive path: the route's
 * `applyUpdateToMessage` and the client's `consumeMessageUpdates` already
 * append Stream tokens to `content`, so the existing parser, panel, version
 * history and markdown export all work unchanged with no new update type and
 * no persistence change. The result itself stays short and never echoes
 * content.
 *
 * It never parks the turn (`mayPark` unset).
 */
export function createArtifactTool(params: { turnBlocks?: string[] } = {}): BuiltinTool {
	const turnBlocks = params.turnBlocks ?? [];
	return {
		name: ARTIFACT_TOOL_NAME,
		definition: artifactToolDefinition,
		// The contract (types, sandbox, deliver-first, update vs rewrite) is the tool
		// description's: it travels with the schema and is offered exactly when this tool
		// is, so the system prompt only adds the one rule the schema cannot carry.
		preprompt: `ARTIFACTS: make at most one artifact call per step; independent artifacts go in separate steps.`,
		async execute(args, ctx) {
			const parsed = baseArgsSchema.safeParse(args);
			if (!parsed.success) {
				const issue = parsed.error.issues[0];
				const path = issue?.path.join(".") ?? "";
				return {
					error: `Invalid artifact arguments${path ? ` at ${path}` : ""}: ${issue?.message ?? "unknown"}. Retry with a corrected call.`,
				};
			}
			// Parallel calls of one turn on one artifact are applied one after the other, in the
			// order they were made: each sees the blocks the earlier ones appended, and the last
			// write wins (ADR 0135).
			const data = parsed.data;
			const identifier = data.identifier;
			if (!ctx.conversationId || !identifier) return applyCall(data, ctx);
			// The user's editor open on this artifact saves and stops first (turn-based editing):
			// the call below then reads the text as the user left it.
			if (data.command !== "create") {
				await lockForAssistantTurn(
					{
						conversationId: ctx.conversationId,
						messageId: ctx.messageId,
						abortSignal: ctx.abortSignal,
					},
					identifier,
					artifactLockTarget
				);
			}
			return withTurnLock(
				turnLockKey(ctx.conversationId, `artifact:${identifier}`, ctx.messageId ?? "current-turn"),
				() => applyCall(data, ctx)
			);
		},
	};

	async function applyCall(
		data: ArtifactArgs,
		ctx: BuiltinToolContext
	): Promise<BuiltinToolResult> {
		let history: HistoryMessage[];
		let pruned: ReadonlySet<string>;
		try {
			({ history, pruned } = await artifactHistory(ctx, turnBlocks));
		} catch (err) {
			logger.warn({ err: String(err) }, "[artifact] failed to load conversation history");
			return { error: "The conversation history could not be read. Retry the call." };
		}
		if (data.command === "read") {
			const read = readArtifact(history, pruned, data);
			return read.ok ? { resultText: read.text } : { error: read.error };
		}
		const turnId = ctx.messageId ?? "current-turn";
		const latest = collectArtifacts(history.filter((m) => m.from === "assistant"))
			.artifacts.get(data.identifier ?? "")
			?.versions.at(-1);
		const markdown = (data.command === "create" ? data.type : latest?.type) === "markdown";
		const files =
			markdown && ctx.conversationId
				? { conversationId: ctx.conversationId, messageId: ctx.messageId }
				: undefined;
		let args = data;
		// old_str may name a picture the way the model placed it; the document holds its reference.
		if (files && latest && data.command === "update" && data.old_str) {
			args = { ...data, old_str: await nameOldPictures(latest.content, data.old_str, files) };
		}
		let resolved = resolveArtifactOp(history, args, turnId);
		if (!resolved.ok) return { error: resolved.error };
		let notes: string[] = [];
		if (files) {
			const placed = await placePictures(args, latest?.content, files);
			if (!placed.ok) return { error: placed.error };
			resolved = resolveArtifactOp(history, placed.args, turnId);
			if (!resolved.ok) return { error: resolved.error };
			// Only now that the call is accepted are the pictures' bytes stored.
			const failed = await placed.store();
			if (failed) return { error: failed };
			notes = placed.notes;
		}
		turnBlocks.push(resolved.block);
		return {
			resultText: [resolved.resultText, ...notes].join("\n"),
			extraUpdates: [{ type: MessageUpdateType.Stream, token: `\n\n${resolved.block}` }],
		};
	}
}
