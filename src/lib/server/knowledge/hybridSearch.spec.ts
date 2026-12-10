/**
 * Hybrid search against a real pgvector Postgres and a real Mongo: the keyword
 * list finds what a vector stand-in cannot, the vector list still finds
 * paraphrases, scopes and permissions are the ones plain search had, and the
 * schema upgrades an existing table.
 * Same setup as mrl.spec.ts (TEST_DATABASE_URL, TEST_MONGODB_URL).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { Pool } from "pg";
import { collections, ready } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import { GatewayCallFailed } from "$lib/server/gatewayServer";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const { embedMock, getMock } = vi.hoisted(() => ({ embedMock: vi.fn(), getMock: vi.fn() }));

vi.mock("$env/dynamic/private", async () => {
	const { readFileSync } = await import("node:fs");
	const { parse } = await import("dotenv");
	const fromFile = parse(readFileSync(`${process.cwd()}/.env`, "utf-8"));
	const env: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(fromFile)) {
		if (!key.startsWith("PUBLIC_")) env[key] = value;
	}
	env.MONGODB_URL = process.env.TEST_MONGODB_URL;
	Object.defineProperty(env, "CHAT_PG_URL", {
		get: () => process.env.CHAT_PG_URL,
		enumerable: true,
	});
	return { env };
});
// `config` snapshots the environment at load, so the operator switch is read
// from the test's own variable here.
vi.mock("./hybrid", async (importOriginal) => ({
	...(await importOriginal<typeof import("./hybrid")>()),
	hybridEnabled: () => process.env.CHAT_KNOWLEDGE_HYBRID !== "false",
}));
vi.mock("./embed", () => ({ embed: embedMock }));
vi.mock("$lib/server/gatewayServer", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/server/gatewayServer")>()),
	gateway: { get: getMock },
}));

/**
 * A stand-in embedder: a text lands on the axis of the first topic it
 * mentions. Two texts about different topics are orthogonal, so the vector
 * list ranks by topic and knows nothing of exact strings.
 */
const TOPICS = [
	"payment", // 0: invoices, terms
	"warranty", // 1
	"gardening", // 2
	"astronomy", // 3
	"cooking", // 4
	"sailing", // 5
	"chess", // 6
	"pottery", // 7
	"cycling", // 8
	"origami", // 9
];
const vecFor = (text: string): number[] => {
	const lower = text.toLowerCase();
	// The identifier query is "about" origami to the stand-in: a decoy.
	if (lower.length < 30 && lower.includes("kx-90417")) return axis(9);
	const topic = TOPICS.findIndex((t) => lower.includes(t));
	return axis(topic < 0 ? 100 : topic);
};
const axis = (n: number) => Array.from({ length: 384 }, (_, i) => (i === n ? 1 : 0));

describe.skipIf(!TEST_DATABASE_URL)("hybrid search", () => {
	let pg: Pool;
	let svc: typeof import("./service");
	let toUuid: typeof import("./db").toUuid;
	const dbName = `cerea_hybrid_${process.pid}`;
	const caller = (userId: ObjectId, email = "owner@example.org") => ({
		userId,
		email,
		groups: [],
		isAdmin: false,
	});
	const owner = caller(new ObjectId());

	beforeAll(async () => {
		const admin = new Pool({ connectionString: TEST_DATABASE_URL });
		await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
		await admin.query(`CREATE DATABASE ${dbName}`);
		await admin.end();
		const url = new URL(TEST_DATABASE_URL as string);
		url.pathname = `/${dbName}`;
		pg = new Pool({ connectionString: url.toString() });
		await pg.query("CREATE EXTENSION IF NOT EXISTS vector");
		process.env.CHAT_PG_URL = url.toString();
		await ready;
		svc = await import("./service");
		const db = await import("./db");
		toUuid = db.toUuid;
		await db.ensureSchema();
		vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
	}, 60_000);

	afterAll(async () => {
		for (const name of ["vectorStores", "knowledgeDocuments", "knowledgeConfig"] as const) {
			await collections[name].deleteMany({});
		}
		const { knowledgePool } = await import("./db");
		await knowledgePool().end();
		await pg.end();
		const admin = new Pool({ connectionString: TEST_DATABASE_URL });
		await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
		await admin.end();
	});

	beforeEach(async () => {
		delete process.env.CHAT_KNOWLEDGE_HYBRID;
		embedMock.mockReset();
		embedMock.mockImplementation(async (_t: string, _m: string, texts: string[]) =>
			texts.map(vecFor)
		);
		getMock.mockReset();
		getMock.mockResolvedValue({ data: [{ id: "model-a", kind: "embedding" }] });
		await collections.vectorStores.deleteMany({});
		await collections.knowledgeDocuments.deleteMany({});
		await collections.knowledgeConfig.deleteMany({});
		await collections.knowledgeConfig.insertOne({
			enabled: true,
			embeddingModel: "model-a",
			chunkChars: 1200,
			chunkOverlap: 150,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await pg.query("DELETE FROM knowledge_chunks");
	});

	/** A base with the contract, the payment terms and eight decoys. */
	async function fixture(sourceRef?: string) {
		const made = await svc.createStore(owner, { name: "library" }, "tok");
		const add = (title: string, text: string, ref?: string) =>
			svc.addText(made.id, owner, "tok", { title, text, source_ref: ref });
		await add("Contract", "The warranty is governed by reference KX-90417/B, signed in Turin.");
		await add("Payments", "Invoices are settled within thirty days. Payment terms apply.");
		for (const topic of TOPICS.slice(2)) {
			await add(
				`Note on ${topic}`,
				`A short note on ${topic}, nothing else.`,
				sourceRef && `${sourceRef}${topic}`
			);
		}
		return made.id;
	}
	const titles = (r: { data: { title: string | null }[] }) => r.data.map((d) => d.title);

	it("finds an exact identifier the vector list misses", async () => {
		const id = await fixture();
		const hybrid = await svc.search(id, owner, "tok", {
			query: "KX-90417/B",
			max_num_results: 1,
		});
		expect(titles(hybrid)).toEqual(["Contract"]);
		expect(hybrid.data[0].match).toBe("both");

		// With the operator switch off it is the vector list alone: the decoy.
		process.env.CHAT_KNOWLEDGE_HYBRID = "false";
		const dense = await svc.search(id, owner, "tok", { query: "KX-90417/B", max_num_results: 1 });
		expect(titles(dense)).toEqual(["Note on origami"]);
		expect(dense.data[0].match).toBeUndefined();
		expect(dense.data[0].score).toBeLessThanOrEqual(1);
	});

	it("matches numbers and accented words regardless of accents", async () => {
		const id = await fixture();
		await svc.addText(id, owner, "tok", {
			title: "Verbale",
			text: "Il comitato si è riunito a Perugia: la delibera numero 4471 è stata approvata.",
		});
		const number = await svc.search(id, owner, "tok", {
			query: "delibera 4471",
			max_num_results: 1,
		});
		expect(titles(number)).toEqual(["Verbale"]);
		const folded = await svc.search(id, owner, "tok", { query: "e Perugià?", max_num_results: 1 });
		expect(titles(folded)).toEqual(["Verbale"]);
	});

	it("still finds a paraphrase through the vector list", async () => {
		const id = await fixture();
		const r = await svc.search(id, owner, "tok", {
			query: "how soon do we have to pay a bill, payment wise",
			max_num_results: 1,
		});
		expect(titles(r)).toEqual(["Payments"]);
	});

	it("falls back to the vector list when the question has no keyword terms", async () => {
		const id = await fixture();
		const r = await svc.search(id, owner, "tok", {
			query: "what is the payment?",
			max_num_results: 2,
		});
		expect(titles(r)[0]).toBe("Payments");
		const none = await svc.search(id, owner, "tok", {
			query: "what is the ... ?!",
			max_num_results: 2,
		});
		expect(none.data.every((d) => d.match === "vector")).toBe(true);
		expect(none.data).toHaveLength(2);
	});

	it("keeps the scopes and permissions of plain search", async () => {
		const id = await fixture();
		const other = await svc.createStore(owner, { name: "other" }, "tok");
		await svc.addText(other.id, owner, "tok", {
			title: "Elsewhere",
			text: "Another contract mentions KX-90417/B too.",
		});
		const r = await svc.search(id, owner, "tok", { query: "KX-90417/B", max_num_results: 10 });
		expect(titles(r)).not.toContain("Elsewhere");

		// A stranger cannot reach the base; a reader through a share can.
		const stranger = caller(new ObjectId(), "x@example.org");
		await expect(svc.search(id, stranger, "tok", { query: "KX-90417/B" })).rejects.toMatchObject({
			status: 404,
		});
		await collections.vectorStores.updateOne({ _id: new ObjectId(id) }, {
			$push: { shares: { kind: "user", principal: "x@example.org" } },
		} as never);
		const shared = await svc.search(id, stranger, "tok", {
			query: "KX-90417/B",
			max_num_results: 1,
		});
		expect(titles(shared)).toEqual(["Contract"]);
	});

	it("leaves out the filtered source and rows whose document is gone", async () => {
		const id = await fixture("chat:");
		await svc.addText(id, owner, "tok", {
			title: "Chat transcript",
			text: "We discussed KX-90417/B at length.",
			source_ref: "chat:one",
		});
		const hidden = await svc.search(
			id,
			owner,
			"tok",
			{ query: "KX-90417/B", max_num_results: 10 },
			{ excludeSourceRefPrefix: "chat:" }
		);
		expect(titles(hidden)).toContain("Contract");
		expect(titles(hidden)).not.toContain("Chat transcript");
		expect(hidden.data.some((d) => d.source_ref?.startsWith("chat:"))).toBe(false);

		// A passage whose document row is gone ("no row, no passage") never ranks.
		const row = await pg.query(
			"SELECT document_id FROM knowledge_chunks WHERE text LIKE '%Turin%'"
		);
		await collections.knowledgeDocuments.deleteOne({
			_id: new ObjectId(row.rows[0].document_id.replace(/-/g, "").slice(0, 24)),
		});
		const orphan = await svc.search(id, owner, "tok", { query: "KX-90417/B", max_num_results: 10 });
		expect(titles(orphan)).not.toContain("Contract");
	});

	it("answers from the keyword list alone for a base whose model the reader cannot use", async () => {
		const id = await fixture();
		getMock.mockResolvedValue({ data: [{ id: "model-z", kind: "embedding" }] });
		embedMock.mockRejectedValue(new GatewayCallFailed(403, "model not permitted for this key"));
		const r = await svc.search(id, owner, "tok", { query: "KX-90417/B" });
		expect(titles(r)).toEqual(["Contract"]);
		expect(r.data[0].match).toBe("keyword");
		// No keyword terms and no vectors: the refusal stands.
		await expect(svc.search(id, owner, "tok", { query: "what is the" })).rejects.toMatchObject({
			status: 409,
		});
	});

	it("queries a few thousand passages quickly", async () => {
		const made = await svc.createStore(owner, { name: "big" }, "tok");
		await svc.addText(made.id, owner, "tok", { title: "Seed", text: "seed" });
		const store = toUuid(made.id);
		const doc = (
			await pg.query("SELECT document_id FROM knowledge_chunks WHERE store_id = $1", [store])
		).rows[0].document_id;
		await pg.query(
			`INSERT INTO knowledge_chunks (store_id, document_id, ordinal, text, token_count, embedding, dimensions)
			 SELECT $1, $2, g, 'filler passage number ' || g || ' about topic ' || (g % 97) || ' and subject ' || (g % 13),
				10, (SELECT array_agg(random()::real) FROM generate_series(1, 384) WHERE g > 0)::vector, 384
			 FROM generate_series(1, 4000) g`,
			[store, doc]
		);
		await pg.query("ANALYZE knowledge_chunks");
		const started = performance.now();
		const r = await svc.search(made.id, owner, "tok", {
			query: "subject 7 topic 11",
			max_num_results: 8,
		});
		const ms = performance.now() - started;
		console.log(`hybrid search over 4000 passages: ${ms.toFixed(0)} ms, ${r.data.length} hits`);
		expect(r.data).toHaveLength(8);
		expect(ms).toBeLessThan(1500);
	});

	it("adds the keyword index to a table that already holds passages", async () => {
		const id = await fixture();
		// The table as an older release left it: no column, no index.
		await pg.query("DROP INDEX ix_knowledge_chunks_tsv");
		await pg.query("ALTER TABLE knowledge_chunks DROP COLUMN tsv");
		// The old module's pool is no longer needed once the schema is re-ensured
		// through a fresh import (the process-wide "ensured" memo starts empty).
		await (await import("./db")).knowledgePool().end();
		vi.resetModules();
		const fresh = await import("./db");
		await fresh.ensureSchema();
		await fresh.ensureSchema();
		const count = await pg.query(
			"SELECT count(*)::int AS n FROM knowledge_chunks WHERE tsv IS NOT NULL"
		);
		const all = await pg.query("SELECT count(*)::int AS n FROM knowledge_chunks");
		expect(count.rows[0].n).toBe(all.rows[0].n);
		expect(all.rows[0].n).toBeGreaterThan(0);
		const found = await pg.query(
			"SELECT count(*)::int AS n FROM knowledge_chunks WHERE store_id = $1 AND tsv @@ websearch_to_tsquery('simple', knowledge_fold('turin'))",
			[toUuid(id)]
		);
		expect(found.rows[0].n).toBe(1);
	});
});
