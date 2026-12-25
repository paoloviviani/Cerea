/**
 * Where a hand edit counts, over many small random trees (fixed seed): after a save the edit is the
 * newest version on its own branch, and another branch's versions change only if that branch shares
 * the message the edit counts from and wrote nothing after it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";

const { ready } = await import("#lib/server/database.ts");
await ready;
const { collections } = await import("#lib/server/database.ts");
const store = await import("./store");
const { pathTo, extendNewest } = await import("./branch");
const { withArtifactEdits } = await import("./rows");
const { collectArtifacts } = await import("#lib/utils/artifacts.ts");

beforeAll(async () => {
	await ready;
}, 30000);
afterAll(async () => {
	await collections.conversations.deleteMany({});
	await collections.artifactEdits.deleteMany({});
});

const tag = (body: string) =>
	`<artifact identifier="memo" type="markdown" title="Memo">${body}</artifact>`;
const update = (identifier: string, body: string) =>
	`<artifact identifier="${identifier}" type="update"><old_str>e</old_str><new_str>${body}</new_str></artifact>`;

type Node = { id: string; from: "user" | "assistant"; content: string; ancestors: string[] };

/** Mulberry32: the same trees on every run. */
function random(seed: number) {
	return (below: number) => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return (((t ^ (t >>> 14)) >>> 0) % 1000) % below;
	};
}

async function read(conversationId: ObjectId) {
	const conv = await collections.conversations.findOne({ _id: conversationId });
	return (await withArtifactEdits(conversationId, conv?.messages ?? [])) as unknown as Node[];
}

const versionsOf = (path: Node[]) => collectArtifacts(path).artifacts.get("memo")?.versions ?? [];
const shown = (path: Node[]) => versionsOf(path).map((v) => v.content);

async function run(seed: number) {
	const next = random(seed);
	const conversationId = new ObjectId();
	const nodes: Node[] = [
		{ id: "q", from: "user", content: "Write", ancestors: [] },
		{ id: "h", from: "assistant", content: tag("e base"), ancestors: ["q"] },
	];
	await collections.conversations.insertOne({
		_id: conversationId,
		messages: nodes,
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const sessions: { key: string; messageId: string; leafId: string; baseVersion: number }[] = [];

	for (let step = 0; step < 14; step++) {
		const what = next(10);
		if (what < 5) {
			const parent = nodes[1 + next(nodes.length - 1)];
			const from = parent.from === "user" ? "assistant" : "user";
			const kind = from === "user" ? 0 : next(6);
			const id = `m${step}`;
			const node: Node = {
				id,
				from,
				ancestors: [...parent.ancestors, parent.id],
				content:
					kind === 1
						? tag(`e ${id}`)
						: kind === 2
							? update("memo", `e ${id}`)
							: kind === 3
								? update("Memo ", `e ${id}`)
								: "Words.",
			};
			nodes.push(node);
			await collections.conversations.updateOne(
				{ _id: conversationId },
				{ $push: { messages: node as never } }
			);
			continue;
		}

		const before = await read(conversationId);
		if (sessions.length === 0 || (what < 8 && sessions.length < 4)) {
			const leafId = nodes[1 + next(nodes.length - 1)].id;
			const leaf = pathTo(before, leafId) ?? [];
			const latest = versionsOf(leaf.some((m) => m.id === "h") ? leaf : []).at(-1);
			if (!latest) continue;
			sessions.push({
				key: `s${sessions.length}`,
				messageId: latest.messageId,
				leafId,
				baseVersion: latest.version,
			});
		}
		const session = sessions[next(sessions.length)];
		const content = `e saved ${seed}.${step}`;
		let saved;
		try {
			saved = await store.saveUserVersion(conversationId, {
				identifier: "memo",
				messageId: session.messageId,
				leafId: session.leafId,
				baseVersion: session.baseVersion,
				content,
				session: session.key,
			});
		} catch (err) {
			if (!(err instanceof store.ArtifactEditError) || err.status !== 409) throw err;
			continue;
		}
		if (saved.unchanged) continue;

		const after = await read(conversationId);
		const own = extendNewest(after, pathTo(after, session.leafId) ?? []);
		const at = `seed ${seed}, step ${step}`;
		expect(shown(own).at(-1), at).toBe(content);
		expect(saved.version, at).toBe(shown(own).length);

		const place = saved.edit.branchId ?? session.messageId;
		const ownIds = new Set(own.map((m) => m.id));
		for (const { id } of after) {
			const was = pathTo(before, id) ?? [];
			const is = pathTo(after, id) ?? [];
			// Part of the edit's own branch.
			if (ownIds.has(id)) continue;
			if (JSON.stringify(shown(was)) === JSON.stringify(shown(is))) continue;
			const order = is.map((m) => m.id);
			expect(order, `${at}: ${id} has the place`).toContain(place);
			const later = versionsOf(was).filter(
				(v) =>
					order.indexOf(v.branchId ?? v.messageId) > order.indexOf(place) &&
					!ownIds.has(v.branchId ?? v.messageId)
			);
			expect(later, `${at}: ${id} wrote nothing later`).toEqual([]);
		}
	}
}

describe("hand edits on random trees", () => {
	it("change their own branch, and no branch that went its own way", async () => {
		for (let seed = 1; seed <= 300; seed++) await run(seed);
	}, 120_000);
});
