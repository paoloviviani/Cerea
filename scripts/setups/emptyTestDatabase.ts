import { MongoClient } from "mongodb";

/**
 * With `TEST_MONGODB_URL` the spec files share one database, one file after the other. Each file
 * starts on empty collections, as it does on its own in-memory server, so rows an earlier file left
 * cannot change its result. The indexes stay: building them again for every file would be slow.
 * Only databases named `*-test`, the suffix `database.ts` adds under Vitest, are touched.
 */
export async function emptyTestDatabases(url: string): Promise<void> {
	const client = await new MongoClient(url).connect();
	try {
		const { databases } = await client.db().admin().listDatabases({ nameOnly: true });
		for (const { name } of databases.filter((d) => d.name.endsWith("-test"))) {
			const db = client.db(name);
			const found = await db.listCollections({ type: "collection" }, { nameOnly: true }).toArray();
			await Promise.all(
				found
					.filter((c) => !c.name.startsWith("system."))
					.map((c) => db.collection(c.name).deleteMany({}))
			);
		}
	} finally {
		await client.close();
	}
}
