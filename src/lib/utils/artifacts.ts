import { thinkBlockPattern } from "#lib/utils/thinkTags.ts";
import type { Message } from "#lib/types/Message.ts";
import { followsOneVersionPerTurn, versionWriteFor } from "#lib/utils/turnVersions.ts";

/**
 * Artifacts: substantial, self-contained pieces of content (apps, documents,
 * components, diagrams) that the model emits inside <artifact> tags. They are
 * rendered in a dedicated side panel with live preview, next to the chat.
 *
 * Two operations exist:
 * - create/rewrite: `<artifact identifier="id" type="html" title="...">full content</artifact>`
 * - update: `<artifact identifier="id" type="update">` containing
 *   `<old_str>…</old_str><new_str>…</new_str>` pairs applied as exact,
 *   first-occurrence string replacements on the latest version. This lets the
 *   model make targeted edits without re-emitting the whole artifact.
 *
 * An operation produces a new version, so the panel can navigate history, except that all
 * the operations one assistant answer makes on the same artifact are ONE version (ADR 0135
 * decision 3, `utils/turnVersions.ts`): the first makes it, later ones update it.
 * Parsing is streaming-safe: unterminated tags yield `closed: false` blocks
 * whose content grows as tokens arrive, and partially-received tags are kept
 * out of the rendered markdown.
 */

export type ArtifactKind =
	"html" | "svg" | "code" | "markdown" | "react" | "mermaid" | "table" | "slides";

const KIND_ALIASES: Record<string, ArtifactKind> = {
	html: "html",
	"text/html": "html",
	svg: "svg",
	"image/svg+xml": "svg",
	code: "code",
	"application/vnd.ant.code": "code",
	markdown: "markdown",
	md: "markdown",
	"text/markdown": "markdown",
	react: "react",
	jsx: "react",
	tsx: "react",
	"application/vnd.ant.react": "react",
	mermaid: "mermaid",
	"application/vnd.ant.mermaid": "mermaid",
	slides: "slides",
	deck: "slides",
	"application/vnd.cerea.slides": "slides",
	table: "table",
	csv: "table",
	"text/csv": "table",
};

export function normalizeArtifactKind(type: string | undefined): ArtifactKind {
	if (!type) return "code";
	return KIND_ALIASES[type.trim().toLowerCase()] ?? "code";
}

export function isPreviewableKind(kind: ArtifactKind): boolean {
	return kind !== "code";
}

export interface ArtifactUpdatePair {
	old: string;
	new: string;
}

export interface ArtifactCreateOp {
	kind: "create";
	identifier: string;
	type: ArtifactKind;
	title: string;
	language?: string;
	content: string;
	closed: boolean;
}

export interface ArtifactUpdateOp {
	kind: "update";
	identifier: string;
	title?: string;
	pairs: ArtifactUpdatePair[];
	closed: boolean;
}

export type ArtifactOperation = ArtifactCreateOp | ArtifactUpdateOp;

export type ArtifactSegment =
	{ type: "text"; content: string } | { type: "artifact"; op: ArtifactOperation };

// Some models double the opening bracket of tags they were taught
// (`<<artifact …>`, `<<old_str>`), so every opening matcher tolerates a run of
// `<` and consumes it whole — otherwise the extra bracket leaks into the prose
// and, worse, `<old_str>…<new_str>` adjacency silently stops matching. The
// lookbehinds start a run of `<` once, so that a long run is read once.
export const OPEN_TAG_REGEX = /(?<!<)<+artifact\b([^>]*)>/i;
export const CLOSE_TAG_REGEX = /(?<!<)<+\/artifact>/i;
// Accept either closer for each half: models under token pressure routinely swap
// them (`<old_str>A</new_str>` or `<new_str>B</old_str>`), which a strict
// `</old_str>`-then-`</new_str>` matcher silently drops. Observed live with both
// GLM-5.2 and Kimi-K2.6.
const UPDATE_TAG_REGEX = /(?<!<)<+(\/?)(old|new)_str>/g;

export function parseAttributes(raw: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	// A name starts where a word does: trying every letter of a long word is quadratic.
	const attrRegex = /(?<![\w-])([\w-]+)\s*=\s*"([^"]*)"/g;
	let match: RegExpExecArray | null;
	while ((match = attrRegex.exec(raw)) !== null) {
		attrs[match[1].toLowerCase()] = match[2];
	}
	return attrs;
}

/**
 * If `text` ends with a partial occurrence of `tag` (e.g. "<artifa" for
 * "<artifact"), return the index where that partial starts, otherwise -1.
 * Used to hide tags that are still streaming in token by token.
 */
function partialTagStart(text: string, tag: string): number {
	let lastOpen = text.lastIndexOf("<");
	if (lastOpen === -1) return -1;
	const tail = text.slice(lastOpen);
	if (tail.length >= tag.length) return -1;
	if (!tag.toLowerCase().startsWith(tail.toLowerCase())) return -1;
	// Swallow any doubled brackets right before the partial tag
	while (lastOpen > 0 && text[lastOpen - 1] === "<") lastOpen -= 1;
	return lastOpen;
}

/** Strip a trailing, partially-streamed `</artifact` fragment from content. */
function trimPartialCloseTag(content: string): string {
	const idx = partialTagStart(content, "</artifact>");
	return idx === -1 ? content : content.slice(0, idx);
}

/**
 * The pairs `<old_str>A</old_str><new_str>B</new_str>` of an update block, either closer for each
 * half. One pass over the tags, not one pattern over the block: a lazy match from every opening
 * tag to the end takes quadratic time when the closers are missing.
 */
export function parseUpdatePairs(inner: string): ArtifactUpdatePair[] {
	const tags = [...inner.matchAll(UPDATE_TAG_REGEX)].map((match) => ({
		start: match.index,
		end: match.index + match[0].length,
		closes: match[1] === "/",
		half: match[2],
	}));
	const pairs: ArtifactUpdatePair[] = [];
	for (let at = 0; at < tags.length; at++) {
		const open = tags[at];
		if (open.closes || open.half !== "old") continue;
		let middle = at + 1;
		while (middle < tags.length) {
			const [close, next] = [tags[middle], tags[middle + 1]];
			if (
				close.closes &&
				next &&
				!next.closes &&
				next.half === "new" &&
				!/\S/.test(inner.slice(close.end, next.start))
			) {
				break;
			}
			middle++;
		}
		let last = middle + 2;
		while (last < tags.length && !tags[last].closes) last++;
		// Nothing after a later opening tag can do what nothing after this one did.
		if (last >= tags.length) break;
		pairs.push({
			old: inner.slice(open.end, tags[middle].start),
			new: inner.slice(tags[middle + 1].end, tags[last].start),
		});
		at = last;
	}
	return pairs;
}

const PAIR_TAGS = ["old_str>", "new_str>", "/old_str>", "/new_str>"];

/**
 * `parseUpdatePairs` for a block still arriving: each call takes the next piece and gives the pairs
 * it completed. A character is read once, and only the pair in progress is kept.
 */
export function updatePairReader(): (piece: string) => ArtifactUpdatePair[] {
	/** The text from `from`, a position in the whole block. */
	let text = "";
	let from = 0;
	let at = 0;
	/** The last character that is not blank. */
	let solid = -1;
	let tag: { start: number; word: string; solidBefore: number } | undefined;
	/** The end of the pair's opening tag, the tag before the one being read, and the halves. */
	let openEnd: number | undefined;
	let previous: { start: number; end: number; closes: boolean } | undefined;
	let halves: { old: string; newStart: number } | undefined;
	const slice = (start: number, end: number) => text.slice(start - from, end - from);
	return (piece) => {
		const done: ArtifactUpdatePair[] = [];
		text += piece;
		for (const char of piece) {
			if (char === "<") {
				if (!tag || tag.word) tag = { start: at, word: "", solidBefore: solid };
			} else if (tag) {
				const word = tag.word + char;
				if (!PAIR_TAGS.some((known) => known.startsWith(word))) {
					tag = undefined;
				} else if (PAIR_TAGS.includes(word)) {
					const { start, solidBefore } = tag;
					const end = at + 1;
					const closes = word.startsWith("/");
					tag = undefined;
					if (openEnd === undefined) {
						if (word === "old_str>") {
							openEnd = end;
							previous = undefined;
						}
					} else if (halves) {
						if (closes) {
							done.push({ old: halves.old, new: slice(halves.newStart, start) });
							openEnd = halves = undefined;
						}
					} else if (word === "new_str>" && previous?.closes && solidBefore < previous.end) {
						halves = { old: slice(openEnd, previous.start), newStart: end };
					} else {
						previous = { start, end, closes };
					}
				} else {
					tag.word = word;
				}
			}
			if (!/\s/.test(char)) solid = at;
			// In UTF-16, as the slices are.
			at += char.length;
		}
		const keep = openEnd ?? at;
		text = text.slice(keep - from);
		from = keep;
		return done;
	};
}

export function buildOperation(attrs: Record<string, string>, inner: string, closed: boolean) {
	const identifier = attrs.identifier || attrs.id || "untitled-artifact";
	const rawType = (attrs.type ?? "").trim().toLowerCase();
	if (rawType === "update") {
		return {
			kind: "update" as const,
			identifier,
			title: attrs.title || undefined,
			pairs: parseUpdatePairs(inner),
			closed,
		};
	}
	// Tolerate a single leading/trailing newline so models can format tags on their own lines
	let content = (closed ? inner : trimPartialCloseTag(inner)).replace(/^\r?\n/, "");
	if (closed) content = content.replace(/\r?\n[ \t]*$/, "");
	// Some models (Kimi-K2.6) double brackets on the content's leading tag too
	// ("<<svg ..."), not just on the protocol tags — collapse it so the stray
	// "<" doesn't render as text in the preview or pollute the code view
	content = content.replace(/^(\s*)<{2,}(?=[!/a-zA-Z])/, "$1<");
	return {
		kind: "create" as const,
		identifier,
		type: normalizeArtifactKind(rawType),
		title: attrs.title || identifier,
		language: attrs.language || undefined,
		content,
		closed,
	};
}

/**
 * Split raw message text into plain-text and artifact segments.
 * Streaming-safe: an unterminated artifact yields a `closed: false` op, and a
 * partially-received opening tag at the very end of the text is hidden.
 */
export function splitArtifactSegments(text: string): ArtifactSegment[] {
	const segments: ArtifactSegment[] = [];
	let cursor = 0;

	const pushText = (content: string) => {
		if (content.length > 0) segments.push({ type: "text", content });
	};

	while (cursor < text.length) {
		const remaining = text.slice(cursor);
		const openMatch = OPEN_TAG_REGEX.exec(remaining);
		if (!openMatch) {
			// Hide a trailing partially-streamed opening tag (e.g. "<artifact iden…")
			const partialAttr = remaining.search(/(?<!<)<+artifact\b[^>]*$/i);
			if (partialAttr !== -1) {
				pushText(remaining.slice(0, partialAttr));
			} else {
				const partial = partialTagStart(remaining, "<artifact");
				pushText(partial === -1 ? remaining : remaining.slice(0, partial));
			}
			break;
		}

		pushText(remaining.slice(0, openMatch.index));

		const attrs = parseAttributes(openMatch[1]);
		const contentStart = openMatch.index + openMatch[0].length;
		const closeMatch = CLOSE_TAG_REGEX.exec(remaining.slice(contentStart));

		if (!closeMatch) {
			// Still streaming: everything after the opening tag belongs to the artifact
			const inner = remaining.slice(contentStart);
			segments.push({ type: "artifact", op: buildOperation(attrs, inner, false) });
			break;
		}

		const inner = remaining.slice(contentStart, contentStart + closeMatch.index);
		segments.push({ type: "artifact", op: buildOperation(attrs, inner, true) });
		cursor += contentStart + closeMatch.index + closeMatch[0].length;
	}

	return segments;
}

export interface ApplyUpdateResult {
	content: string;
	applied: number;
	failed: number;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Collapse curly quotes and en/em dashes to their ASCII forms so an old_str that
 * uses (or omits) them still matches content stored the other way. Every
 * substitution is 1:1, so length is preserved and an offset found in the
 * normalized string maps straight back to the raw string (this is what lets
 * findMatch search the normalized text but slice the raw content). Unicode
 * spaces (NBSP etc.) need no handling here — they are already covered by the
 * whitespace-tolerant regex below, since JS `\\s` matches them.
 */
function normalizeTypography(s: string): string {
	return s
		.replace(/[‘’‚‛′]/g, "'")
		.replace(/[“”„‟″]/g, '"')
		.replace(/[‐‑‒–—―−]/g, "-");
}

/**
 * Locate `needle` in `content`. Exact match first; if that fails, retry with
 * every whitespace run collapsed to \s+ — models routinely mis-copy
 * indentation in old_str, and a strict-only match would turn the whole edit
 * into a silent no-op (observed live with Kimi-K2.6 counting spaces).
 * Bracket runs are matched loosely the same way ("<<svg" ≈ "<svg"), since the
 * stored content is normalized but models quote their own raw output. Both
 * sides are also typography-normalized (curly quotes, en/em dashes) before
 * matching.
 */
function findMatch(content: string, needle: string): { start: number; end: number } | null {
	// Substitutions are 1:1, so offsets in the normalized strings index the raw
	// `content` directly — no offset remapping needed.
	const nContent = normalizeTypography(content);
	const nNeedle = normalizeTypography(needle);
	const exact = nContent.indexOf(nNeedle);
	if (exact !== -1) return { start: exact, end: exact + nNeedle.length };
	const trimmed = nNeedle.trim();
	if (!trimmed) return null;
	try {
		const pattern = new RegExp(
			escapeRegExp(trimmed.replace(/<{2,}/g, "<")).replace(/</g, "<+").replace(/\s+/g, "\\s+")
		);
		const match = pattern.exec(nContent);
		if (match) return { start: match.index, end: match.index + match[0].length };
	} catch {
		// needle too large/odd for a regex — treat as not found
	}
	return null;
}

/**
 * Apply find/replace pairs to a base version. Only the first occurrence is
 * replaced (whitespace-tolerant fallback, see findMatch). Failed pairs are
 * skipped so one bad match doesn't void the rest of the edit.
 */
export function applyArtifactUpdate(base: string, pairs: ArtifactUpdatePair[]): ApplyUpdateResult {
	let content = base;
	let applied = 0;
	let failed = 0;
	for (const pair of pairs) {
		if (pair.old.length === 0) {
			failed += 1;
			continue;
		}
		const match = findMatch(content, pair.old);
		if (!match) {
			failed += 1;
			continue;
		}
		content = content.slice(0, match.start) + pair.new + content.slice(match.end);
		applied += 1;
	}
	return { content, applied, failed };
}

export type ArtifactOpLabel = "create" | "rewrite" | "update" | "edit";

export interface ArtifactVersion {
	identifier: string;
	type: ArtifactKind;
	title: string;
	language?: string;
	content: string;
	/**
	 * What the Preview tab renders, when that is not `content` itself: a page the coding agent
	 * showed, bundled with the files it names (ADR 0150 item 2). Never the source: the Code tab,
	 * Copy, Download and the diff all use `content`.
	 */
	previewContent?: string;
	complete: boolean;
	/** Generation ended (abort/error) before the closing tag arrived */
	interrupted?: boolean;
	op: ArtifactOpLabel;
	/** 1-based version number within the artifact */
	version: number;
	messageId: Message["id"];
	/** A hand edit that counts only on a branch containing this message (`ArtifactEdit.branchId`). */
	branchId?: Message["id"];
	/** For updates: number of find/replace pairs that did not match */
	failedPairs?: number;
	/** Who made it: absent is the assistant. A `user` version is a hand edit in the editor. */
	author?: "assistant" | "user";
	/** A user version saved because the assistant's turn was about to touch the artifact. */
	beforeAssistant?: true;
	/** `artifactVersionKey` of the operation that made it: how a deleted version is named. */
	opKey?: string;
	/**
	 * Every operation of the answer that went into this version, the first being `opKey`: a
	 * version deleted by the owner is recorded under the first, and cards point at them all.
	 */
	opKeys?: string[];
	/** The owner deleted this version: it stays in the list (numbers never shift) but shows no content. */
	deleted?: true;
	/**
	 * Set only on a file the coding agent showed in /code (`show_user`), whose
	 * "version" is the file itself, read from the computer: how it stands now.
	 * `gone`: no longer on the computer; `changed`: not the revision the agent
	 * showed (the card and panel show the current file); `error`: could not be
	 * read; `offline`: never read, and the computer is offline now. `notLoaded`: files a page names that were not bundled into it
	 * (ADR 0150 item 2: outside its folder, absolute, refused, past the bounds).
	 * `content` is always the file as it is (Code tab, Copy, Download, diff).
	 */
	presented?: {
		path: string;
		state?: "gone" | "changed" | "error" | "offline";
		notLoaded?: string[];
		/** No copy of the file is kept in Cerea (past a cap): it opens from the computer. */
		notKept?: true;
	};
	/**
	 * The name of the computer whose agent made this version, on a version Cerea kept a copy of
	 * (ADR 0150 item 3): the panel's history says "Agent on <computer>".
	 */
	agentOn?: string;
}

export interface Artifact {
	identifier: string;
	versions: ArtifactVersion[];
}

export interface ArtifactCardRef {
	identifier: string;
	/** 1-based version this card points at; -1 when the op couldn't be applied */
	version: number;
}

export interface ArtifactRegistry {
	artifacts: Map<string, Artifact>;
	/** Lookup for inline cards, keyed by `${messageId}:${opIndexWithinMessage}` */
	byMessageOp: Map<string, ArtifactCardRef>;
	/** The artifact version currently being streamed, if any */
	streaming?: ArtifactCardRef;
}

export function artifactOpKey(messageId: Message["id"], opIndex: number): string {
	return `${messageId}:${opIndex}`;
}

/** The key under which a deleted text version is recorded on the conversation. */
export const artifactVersionKey = artifactOpKey;

/**
 * The artifact's latest version when this answer already made it and the answer follows
 * the one-version-per-turn rule: the version a further write of the answer updates.
 */
function ownVersion(
	artifact: Artifact,
	message: Pick<Message, "id" | "oneVersionPerTurn">
): ArtifactVersion | undefined {
	const latest = artifact.versions.at(-1);
	if (!latest) return undefined;
	const write = versionWriteFor(
		{
			turnId: latest.messageId,
			author: latest.author,
			oneVersionPerTurn: followsOneVersionPerTurn(message),
		},
		{ turnId: message.id }
	);
	return write === "update-in-turn" ? latest : undefined;
}

/** Add a further operation of the answer to its version. */
function extend(version: ArtifactVersion, key: string, pruned?: ReadonlySet<string>): void {
	version.opKeys = [...(version.opKeys ?? (version.opKey ? [version.opKey] : [])), key];
	if (pruned?.has(key)) version.deleted = true;
}

/** Case/whitespace-insensitive identifier key, for tolerant update linking. */
function normalizeIdentifier(id: string): string {
	return id.trim().toLowerCase();
}

/** The key under which a user version is named (it cannot be deleted by "Delete older versions" yet). */
export function artifactEditKey(messageId: Message["id"], editId: string): string {
	return `${messageId}:edit:${editId}`;
}

/**
 * The versions the user made by hand after this answer: each is a new version of the artifact,
 * built on the latest one's type and title. An edit of an artifact that does not exist (yet) is
 * ignored; the same edit id is never applied twice.
 */
function applyArtifactEdits(
	artifacts: Map<string, Artifact>,
	message: Partial<Pick<Message, "artifactEdits">> & Pick<Message, "id">,
	onPath: () => ReadonlySet<string>,
	pruned?: ReadonlySet<string>
): void {
	for (const edit of message.artifactEdits ?? []) {
		if (edit.branchId && !onPath().has(edit.branchId)) continue;
		const artifact = artifacts.get(edit.identifier);
		const base = artifact?.versions.at(-1);
		if (!artifact || !base) continue;
		const key = artifactEditKey(message.id, edit.id);
		if (artifact.versions.some((v) => v.opKey === key)) continue;
		artifact.versions.push({
			identifier: artifact.identifier,
			type: base.type,
			title: base.title,
			language: base.language,
			content: edit.content,
			complete: true,
			op: "edit",
			version: artifact.versions.length + 1,
			messageId: message.id,
			author: "user",
			...(edit.branchId ? { branchId: edit.branchId } : {}),
			...(edit.beforeAssistant ? { beforeAssistant: true as const } : {}),
			opKey: key,
			opKeys: [key],
			...(pruned?.has(key) ? { deleted: true as const } : {}),
		});
	}
}

/**
 * The artifact operations a message writes, in order (`opIndex` numbering). Think reasoning is
 * dropped before parsing: models rehearse artifact tags in there, which must not become phantom
 * versions. Mirrors ChatMessage, which splits think blocks out before expanding artifact cards,
 * keeping opIndex numbering consistent between the two.
 */
export function artifactOpsOf(content: string): ArtifactOperation[] {
	if (!content.includes("<artifact")) return [];
	return splitArtifactSegments(content.replace(thinkBlockPattern("gi"), "")).flatMap((segment) =>
		segment.type === "artifact" ? [segment.op] : []
	);
}

/**
 * Walk the active conversation path and fold artifact operations into
 * versioned artifacts. `messages` is the whole path, not only its answers (see `ArtifactEdit.branchId`). Updates apply onto the latest version of the same
 * identifier; re-emitting a known identifier counts as a rewrite.
 *
 * `liveMessageId` is the message currently receiving tokens, if any. An
 * unclosed tag only means "still streaming" there; anywhere else nothing can
 * append to the content anymore (aborted or errored generation), so the
 * version is final and flagged `interrupted` instead of spinning forever.
 */
export function collectArtifacts(
	messages: Array<
		Pick<Message, "id" | "from" | "content" | "oneVersionPerTurn"> &
			Partial<Pick<Message, "artifactEdits">>
	>,
	liveMessageId?: Message["id"],
	/** Keys of versions the owner deleted: they are still applied (later updates build on them) but flagged. */
	pruned?: ReadonlySet<string>
): ArtifactRegistry {
	const artifacts = new Map<string, Artifact>();
	const byMessageOp = new Map<string, ArtifactCardRef>();
	let streaming: ArtifactCardRef | undefined;
	// The ids of the whole path, questions too: a hand edit can count from any of them.
	let ids: Set<string> | undefined;
	const onPath = () => (ids ??= new Set(messages.map((m) => m.id)));

	for (const message of messages) {
		if (message.from !== "assistant") continue;

		let opIndex = 0;
		for (const op of artifactOpsOf(message.content)) {
			const key = artifactOpKey(message.id, opIndex);
			opIndex += 1;

			let artifact = artifacts.get(op.identifier);
			const isLive = !op.closed && message.id === liveMessageId;
			const interrupted = !op.closed && !isLive;

			if (op.kind === "create") {
				if (!artifact) {
					artifact = { identifier: op.identifier, versions: [] };
					artifacts.set(op.identifier, artifact);
				}
				const own = ownVersion(artifact, message);
				if (own) {
					// A second write of the answer: the answer's version takes the new content.
					Object.assign(own, {
						type: op.type,
						title: op.title,
						language: op.language,
						content: op.content,
						complete: !isLive,
						interrupted,
						op: own.op === "create" ? "create" : "rewrite",
					});
					extend(own, key, pruned);
					byMessageOp.set(key, { identifier: op.identifier, version: own.version });
					if (isLive) streaming = { identifier: op.identifier, version: own.version };
					continue;
				}
				const version: ArtifactVersion = {
					identifier: op.identifier,
					type: op.type,
					title: op.title,
					language: op.language,
					content: op.content,
					complete: !isLive,
					interrupted,
					op: artifact.versions.length > 0 ? "rewrite" : "create",
					version: artifact.versions.length + 1,
					messageId: message.id,
					opKey: key,
					opKeys: [key],
					...(pruned?.has(key) ? { deleted: true as const } : {}),
				};
				artifact.versions.push(version);
				byMessageOp.set(key, { identifier: op.identifier, version: version.version });
				if (isLive) {
					streaming = { identifier: op.identifier, version: version.version };
				}
				continue;
			}

			// update op
			// Models sometimes rename the identifier when editing (e.g. green-button ->
			// blue-button) or drift its case/whitespace, which would orphan the update as a
			// dead "couldn't be linked" card. When the id doesn't match an existing artifact,
			// first try a normalized (case/whitespace-insensitive) match so a drifted id hits
			// the artifact it meant; otherwise fall back to the most-recently-created one (an
			// update is by definition an edit to existing content, and the Map preserves
			// insertion order). Only leave a disabled card when there's nothing to link to.
			if (!artifact && artifacts.size > 0) {
				const wanted = normalizeIdentifier(op.identifier);
				const normalizedMatches = [...artifacts.values()].filter(
					(a) => normalizeIdentifier(a.identifier) === wanted
				);
				artifact =
					normalizedMatches.length === 1 ? normalizedMatches[0] : [...artifacts.values()].at(-1);
			}
			const base = artifact?.versions.at(-1);
			if (!artifact || !base) {
				byMessageOp.set(key, { identifier: op.identifier, version: -1 });
				continue;
			}
			const result = applyArtifactUpdate(base.content, op.pairs);
			const failedPairs = Math.max(result.failed, !isLive && op.pairs.length === 0 ? 1 : 0);
			const own = ownVersion(artifact, message);
			if (own) {
				// A later write of the answer on the artifact it already wrote: same version.
				Object.assign(own, {
					title: op.title || base.title,
					content: result.content,
					complete: !isLive,
					interrupted,
					failedPairs: (own.failedPairs ?? 0) + failedPairs,
				});
				extend(own, key, pruned);
				byMessageOp.set(key, { identifier: artifact.identifier, version: own.version });
				if (isLive) streaming = { identifier: artifact.identifier, version: own.version };
				continue;
			}
			// Use the resolved artifact's identifier (not op.identifier, which may be the
			// renamed/mismatched one) so the new version attaches to the right artifact and
			// the card resolves it.
			const version: ArtifactVersion = {
				identifier: artifact.identifier,
				type: base.type,
				title: op.title || base.title,
				language: base.language,
				content: result.content,
				complete: !isLive,
				interrupted,
				op: "update",
				version: artifact.versions.length + 1,
				messageId: message.id,
				opKey: key,
				opKeys: [key],
				...(pruned?.has(key) ? { deleted: true as const } : {}),
				// A finished update with zero parsed pairs is a no-op the model
				// didn't intend — surface it as a failed edit instead of silently
				// showing "Edited" with unchanged content.
				failedPairs,
			};
			artifact.versions.push(version);
			byMessageOp.set(key, { identifier: artifact.identifier, version: version.version });
			if (isLive) {
				streaming = { identifier: artifact.identifier, version: version.version };
			}
		}
		applyArtifactEdits(artifacts, message, onPath, pruned);
	}

	return { artifacts, byMessageOp, streaming };
}

/** Remove artifact blocks from text (used for clipboard copies of messages). */
export function stripArtifacts(text: string): string {
	if (!text.includes("<artifact")) return text;
	return splitArtifactSegments(text)
		.map((segment) => (segment.type === "text" ? segment.content : ""))
		.join("")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

const CODE_LANGUAGE_EXTENSIONS: Record<string, string> = {
	python: "py",
	javascript: "js",
	typescript: "ts",
	java: "java",
	c: "c",
	cpp: "cpp",
	"c++": "cpp",
	csharp: "cs",
	go: "go",
	rust: "rs",
	ruby: "rb",
	php: "php",
	swift: "swift",
	kotlin: "kt",
	bash: "sh",
	shell: "sh",
	sql: "sql",
	json: "json",
	yaml: "yaml",
	css: "css",
	scss: "scss",
	html: "html",
};

/** Whether a slides artifact is HTML `<section>` slides rather than Markdown. */
export function isHtmlDeck(content: string): boolean {
	return /<section[\s>]/i.test(content);
}

function fileExtension(version: ArtifactVersion): string {
	switch (version.type) {
		case "html":
			return "html";
		case "svg":
			return "svg";
		case "markdown":
			return "md";
		case "slides":
			// HTML <section> slides are the main format; Markdown is the shortcut
			return isHtmlDeck(version.content) ? "html" : "md";
		case "mermaid":
			return "mmd";
		case "table":
			return "csv";
		case "react":
			return "jsx";
		case "code":
			return CODE_LANGUAGE_EXTENSIONS[version.language?.toLowerCase() ?? ""] ?? "txt";
	}
}

export function artifactFileName(version: ArtifactVersion): string {
	return `${version.identifier}.${fileExtension(version)}`;
}
