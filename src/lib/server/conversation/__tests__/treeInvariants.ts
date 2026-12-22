/**
 * What any stored message tree must hold, however it was written: unique ids, one root, every
 * other message listed in exactly one parent's `children` (and listed once), and an `ancestors`
 * chain that leads from the root to that parent.
 */
import type { Message } from "#lib/types/Message.ts";

export function treeProblems(conv: { rootMessageId?: string; messages: Message[] }): string[] {
	const problems: string[] = [];
	const byId = new Map<string, Message>();
	for (const message of conv.messages) {
		if (byId.has(message.id)) problems.push(`duplicate id ${message.id}`);
		byId.set(message.id, message);
	}
	const listedBy = new Map<string, string[]>();
	for (const message of conv.messages) {
		for (const child of message.children ?? []) {
			if (!byId.has(child)) problems.push(`${message.id} lists a missing child ${child}`);
			listedBy.set(child, [...(listedBy.get(child) ?? []), message.id]);
		}
	}
	for (const message of conv.messages) {
		const parents = listedBy.get(message.id) ?? [];
		const ancestors = message.ancestors ?? [];
		if (message.id === conv.rootMessageId) {
			if (ancestors.length || parents.length) problems.push(`root ${message.id} has a parent`);
			continue;
		}
		if (parents.length !== 1) {
			problems.push(`${message.id} is listed ${parents.length} times as a child`);
			continue;
		}
		const parent = byId.get(parents[0]);
		const expected = [...(parent?.ancestors ?? []), parents[0]];
		if (ancestors.join() !== expected.join()) {
			problems.push(`${message.id} has ancestors that do not follow its parent`);
		}
	}
	return problems;
}
