/**
 * A chat is a tree (`ancestors`: Try again and editing a question make sibling branches), and an
 * artifact's version is counted on a branch: version N made by message M is its number on the
 * path root..M, as the page counts it. Over all messages at once, numbers shift and an `update`
 * lands on a sibling's content. "Newest" is the last in the array order of `messages`.
 */
import { collectArtifacts, type Artifact } from "#lib/utils/artifacts.ts";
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
	for (let next = child.get(tail.id ?? ""); next; next = child.get(next.id ?? "")) {
		extended.push(next);
	}
	return extended;
}

type ArtifactNode = Node &
	Pick<Message, "from" | "content" | "oneVersionPerTurn"> &
	Partial<Pick<Message, "artifactEdits">> & { id: string };

/**
 * Each artifact as it stands on its newest branch: the versions on the path to the newest message
 * that writes it.
 */
export function newestArtifacts<M extends ArtifactNode>(
	messages: M[],
	pruned?: ReadonlySet<string>
): Map<string, Artifact> {
	const found = new Map<string, Artifact>();
	// A path's registry also holds, as a prefix, that of every message on it: one pass per branch.
	const registries = new Map<string, Map<string, Artifact>>();
	for (const message of messages.toReversed()) {
		if (message.from !== "assistant") continue;
		if (!message.content.includes("<artifact") && !message.artifactEdits?.length) continue;
		let registry = registries.get(message.id);
		if (!registry) {
			const path = pathTo(messages, message.id) ?? [];
			registry = collectArtifacts(path, undefined, pruned).artifacts;
			for (const each of path) registries.set(each.id, registry);
		}
		for (const { identifier, versions } of registry.values()) {
			if (found.has(identifier)) continue;
			const last = versions.findLastIndex((v) => v.messageId === message.id);
			if (last !== -1) found.set(identifier, { identifier, versions: versions.slice(0, last + 1) });
		}
	}
	return found;
}
