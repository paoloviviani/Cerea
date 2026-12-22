/** `database.ts` creates its indexes without awaiting them: wait for the one a spec relies on. */
import { collections } from "#lib/server/database.ts";
import type { Collection, Document } from "mongodb";

export async function indexesReady(name: keyof typeof collections, index: string): Promise<void> {
	const collection = collections[name] as unknown as Collection<Document>;
	for (let i = 0; i < 300; i++) {
		const indexes = await collection.indexes().catch(() => []);
		if (indexes.some((have) => have.name === index)) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`${String(name)}: index ${index} never appeared`);
}
