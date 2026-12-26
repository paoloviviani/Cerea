import type { Message } from "#lib/types/Message.ts";
import {
	applyArtifactUpdate,
	artifactOpKey,
	artifactOpsOf,
	collectArtifacts,
	type ArtifactVersion,
} from "#lib/utils/artifacts.ts";

export interface TreeNode {
	message: Message;
	parentId: string | undefined;
}

/**
 * The whole text of each version that is a change to a deleted one, by its operation's key. An app
 * gets no text of a deleted version, so it could not make these itself; the ones after them it can.
 * `nodes` have their hand edits.
 */
export function textsOnDeleted(
	nodes: readonly TreeNode[],
	pruned: ReadonlySet<string>
): ReadonlyMap<string, string> {
	const texts = new Map<string, string>();
	if (pruned.size === 0) return texts;
	const byId = new Map(nodes.map((node) => [node.message.id, node]));
	const parents = new Set(nodes.map((node) => node.parentId));
	for (const leaf of nodes) {
		if (parents.has(leaf.message.id)) continue;
		const path: Message[] = [];
		const seen = new Set<string>();
		for (
			let node: TreeNode | undefined = leaf;
			node && !seen.has(node.message.id);
			node = byId.get(node.parentId ?? "")
		) {
			seen.add(node.message.id);
			path.push(node.message);
		}
		const { artifacts } = collectArtifacts(path.reverse(), undefined, pruned);
		for (const { versions } of artifacts.values()) {
			versions.forEach((version, i) => {
				const base = versions[i - 1];
				if (!base?.deleted || version.deleted || version.op !== "update") return;
				const text = firstText(byId.get(version.messageId)?.message, version, base);
				if (text !== undefined) texts.set(version.opKey as string, text);
			});
		}
	}
	return texts;
}

/** After the version's first operation alone: the answer's later ones are applied to it. */
function firstText(message: Message | undefined, version: ArtifactVersion, base: ArtifactVersion) {
	const op = artifactOpsOf(message?.content ?? "").find(
		(_, i) => artifactOpKey(version.messageId, i) === version.opKey
	);
	return op?.kind === "update" ? applyArtifactUpdate(base.content, op.pairs).content : undefined;
}
