/**
 * A chat is a tree (`ancestors`: Try again and editing a question make sibling branches), and an
 * artifact's version is counted on a branch: version N made by message M is its number on the
 * path root..M, as the page counts it. Over all messages at once, numbers shift and an `update`
 * lands on a sibling's content. "Newest" is the last in the array order of `messages`.
 */
import {
	artifactOpsOf,
	collectArtifacts,
	type Artifact,
	type ArtifactOperation,
} from "#lib/utils/artifacts.ts";
import type { Message } from "#lib/types/Message.ts";

type Node = { id?: string; ancestors?: string[] };

/**
 * The message's ancestors and itself, in order; undefined for an unknown id. A message without
 * `ancestors` (a legacy linear chat) is on the one branch up to it. Ancestors that are not in
 * `messages` (a projection that left them out) are skipped.
 */
export function pathTo<M extends Node>(messages: M[], id: string): M[] | undefined {
	const at = messages.findIndex((m) => m.id === id);
	if (at === -1) return undefined;
	const target = messages[at];
	if (!target.ancestors) return messages.slice(0, at + 1);
	const byId = new Map(messages.map((m) => [m.id, m]));
	return [...target.ancestors.flatMap((a) => byId.get(a) ?? []), target];
}

/** The path carried downwards through the newest child each time. */
export function extendNewest<M extends Node>(messages: M[], path: M[]): M[] {
	const tail = path.at(-1);
	if (!tail) return path;
	// A legacy chat's last message has no `ancestors`: what follows it is the same branch.
	if (!tail.ancestors) return messages.slice();
	const child = new Map<string, M>();
	for (const message of messages) {
		const parent = message.ancestors?.at(-1);
		if (parent !== undefined) child.set(parent, message);
	}
	const extended = path.slice();
	// A broken tree must not loop for ever.
	const seen = new Set(extended);
	for (
		let next = child.get(tail.id ?? "");
		next && !seen.has(next);
		next = child.get(next.id ?? "")
	) {
		seen.add(next);
		extended.push(next);
	}
	return extended;
}

type ArtifactNode = Node &
	Pick<Message, "from" | "content" | "oneVersionPerTurn"> &
	Partial<Pick<Message, "artifactEdits">> & { id: string };

type Edits = NonNullable<Message["artifactEdits"]>;

/** The hand edits by the message they count from: `branchId`, else the message they are stored on. */
function editsByPlace(messages: ArtifactNode[]): Map<string, Edits> {
	const places = new Map<string, Edits>();
	for (const message of messages) {
		for (const edit of message.artifactEdits ?? []) {
			const place = edit.branchId ?? message.id;
			places.set(place, [...(places.get(place) ?? []), edit]);
		}
	}
	return places;
}

/**
 * Whether a message wrote the artifact: in the assistant's own tags, or by a hand edit counting
 * from it. A branch is collected once for all its messages when they are asked from the end.
 */
function writersOf<M extends ArtifactNode>(messages: M[], identifier: string) {
	const places = editsByPlace(messages);
	const told = new Map<string, boolean>();
	return {
		byHand: (message: M) =>
			places.get(message.id)?.some((edit) => edit.identifier === identifier) ?? false,
		byAssistant: (message: M) => {
			if (message.from !== "assistant" || !message.content.includes("<artifact")) return false;
			if (!told.has(message.id)) {
				const path = pathTo(messages, message.id) ?? [];
				const versions = collectArtifacts(path).artifacts.get(identifier)?.versions ?? [];
				const made = new Set(versions.flatMap((v) => (v.author === "user" ? [] : [v.messageId])));
				for (const each of path) told.set(each.id, made.has(each.id));
			}
			return told.get(message.id) === true;
		},
	};
}

/**
 * The message a new hand edit, stored on `host`, counts from (`ArtifactEdit.branchId`). `shown` is
 * the branch being edited, carried to its newest end. Undefined while no branch below the host
 * writes the artifact, so that later branches keep the edit; else the first message of `shown`
 * below the host under which no branch writes it, or the end of `shown`. An earlier edit counting
 * from a message leaves it free for the next one: a retry there keeps both.
 */
export function editBranchId<M extends ArtifactNode>(
	messages: M[],
	shown: M[],
	host: M,
	identifier: string
): string | undefined {
	const writes = writersOf(messages, identifier);
	/** The messages with a write below them, or an answer's own. */
	const written = new Set<string>();
	for (const message of messages.toReversed()) {
		if (!message.ancestors?.includes(host.id)) continue;
		const own = writes.byAssistant(message);
		if (!own && !writes.byHand(message)) continue;
		for (const id of message.ancestors) written.add(id);
		if (own) written.add(message.id);
	}
	if (written.size === 0) return undefined;
	const below = shown.slice(shown.findIndex((m) => m.id === host.id) + 1);
	return (below.find((m) => !written.has(m.id)) ?? below.at(-1))?.id;
}

/**
 * Whether a branch other than `shown` wrote the artifact below `place`: changing an edit that
 * counts from there would change that branch under what it wrote.
 */
export function writtenElsewhere<M extends ArtifactNode>(
	messages: M[],
	shown: M[],
	place: string,
	identifier: string
): boolean {
	const writes = writersOf(messages, identifier);
	const onShown = new Set(shown.map((m) => m.id));
	return messages
		.toReversed()
		.some(
			(m) =>
				!onShown.has(m.id) &&
				m.ancestors?.includes(place) &&
				(writes.byHand(m) || writes.byAssistant(m))
		);
}

/**
 * Each artifact as it stands on its newest branch: the versions on the path to the newest message
 * that writes it (or that a hand edit counts from).
 */
export function newestArtifacts<M extends ArtifactNode>(
	messages: M[],
	pruned?: ReadonlySet<string>
): Map<string, Artifact> {
	const found = new Map<string, Artifact>();
	const places = editsByPlace(messages);
	// A path's registry also holds, as a prefix, that of the messages on it: one pass per branch.
	const registries = new Map<string, Map<string, Artifact>>();
	const parsed = new Map<M, ArtifactOperation[]>();
	const opsOf = (message: M) => {
		let ops = parsed.get(message);
		if (!ops) {
			ops = message.from === "assistant" ? artifactOpsOf(message.content) : [];
			parsed.set(message, ops);
		}
		return ops;
	};
	/**
	 * Whether this message can only write artifacts already found. An update whose identifier no
	 * earlier message of the path created goes to another artifact (`collectArtifacts`).
	 */
	const nothingNew = (message: M, path: M[]) => {
		const ops = opsOf(message);
		const edits = places.get(message.id) ?? [];
		if (![...ops, ...edits].every((write) => found.has(write.identifier))) return false;
		const updated = ops.flatMap((op) => (op.kind === "update" ? [op.identifier] : []));
		if (updated.length === 0) return true;
		const created = new Set(
			path.flatMap((m) => opsOf(m).flatMap((op) => (op.kind === "create" ? [op.identifier] : [])))
		);
		return updated.every((identifier) => created.has(identifier));
	};

	for (const message of messages.toReversed()) {
		const writes = message.from === "assistant" && message.content.includes("<artifact");
		if (!writes && !places.has(message.id)) continue;
		let registry = registries.get(message.id);
		if (!registry) {
			const path = pathTo(messages, message.id) ?? [];
			if (nothingNew(message, path)) continue;
			registry = collectArtifacts(path, undefined, pruned).artifacts;
			// An edit that counts from further down is not on the shorter paths above it.
			const at = new Map(path.map((m, i) => [m.id, i]));
			const floor = Math.max(
				0,
				...path.flatMap((m) =>
					(m.artifactEdits ?? []).map((e) => (e.branchId ? (at.get(e.branchId) ?? 0) : 0))
				)
			);
			for (const each of path.slice(floor)) registries.set(each.id, registry);
		}
		for (const { identifier, versions } of registry.values()) {
			if (found.has(identifier)) continue;
			const last = versions.findLastIndex((v) => (v.branchId ?? v.messageId) === message.id);
			if (last !== -1) found.set(identifier, { identifier, versions: versions.slice(0, last + 1) });
		}
	}
	return found;
}
