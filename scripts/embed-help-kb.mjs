#!/usr/bin/env node
/**
 * Optional: precomputes vector embeddings for Cerea's embedded help KB
 * (`src/lib/server/help/helpKb.json`) using any OpenAI-compatible or Pystino
 * `/v1/embeddings` endpoint, writing `src/lib/server/help/helpKb.vectors.json`.
 *
 * Usage:
 *   OPENAI_BASE_URL=https://your-pystino/v1 \
 *   OPENAI_API_KEY=... \
 *   HELP_EMBED_MODEL=your-embedding-model \
 *   node scripts/embed-help-kb.mjs
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const KB_FILE = join(ROOT, "src/lib/server/help/helpKb.json");
const OUT_FILE = join(ROOT, "src/lib/server/help/helpKb.vectors.json");

const BASE_URL = (process.env.HELP_EMBED_URL || process.env.OPENAI_BASE_URL || "").replace(
	/\/+$/,
	""
);
const API_KEY = process.env.HELP_EMBED_API_KEY || process.env.OPENAI_API_KEY || "";
const MODEL = process.env.HELP_EMBED_MODEL || "";
const BATCH_SIZE = Number(process.env.HELP_EMBED_BATCH_SIZE || "32");

if (!BASE_URL || !MODEL) {
	console.error(
		"Set HELP_EMBED_URL (or OPENAI_BASE_URL) and HELP_EMBED_MODEL to embed the help KB."
	);
	process.exit(1);
}

async function embedBatch(inputs) {
	const res = await fetch(`${BASE_URL}/embeddings`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(API_KEY ? { authorization: `Bearer ${API_KEY}` } : {}),
		},
		body: JSON.stringify({ model: MODEL, input: inputs }),
	});
	if (!res.ok) {
		const text = await res.text();
		throw new Error(`Embedding request failed (${res.status}): ${text.slice(0, 300)}`);
	}
	const body = await res.json();
	const rows = [...(body.data ?? [])].sort((a, b) => a.index - b.index);
	return rows.map((r) => r.embedding);
}

async function main() {
	const kb = JSON.parse(readFileSync(KB_FILE, "utf8"));
	const vectors = {};
	let dimensions = 0;

	for (let i = 0; i < kb.entries.length; i += BATCH_SIZE) {
		const batch = kb.entries.slice(i, i + BATCH_SIZE);
		const texts = batch.map((e) =>
			`${e.title} (${e.component} · ${e.category})\n${e.section}\n${e.text}`.slice(0, 2000)
		);
		const embs = await embedBatch(texts);
		batch.forEach((entry, idx) => {
			vectors[entry.id] = embs[idx];
			if (!dimensions && Array.isArray(embs[idx])) dimensions = embs[idx].length;
		});
		process.stdout.write(`\rEmbedded ${Math.min(i + BATCH_SIZE, kb.entries.length)}/${kb.entries.length}`);
	}
	console.log("");

	writeFileSync(
		OUT_FILE,
		JSON.stringify({
			model: MODEL,
			dimensions,
			generatedAt: new Date().toISOString(),
			vectors,
		}),
		"utf8"
	);
	console.log(`Wrote ${OUT_FILE} (${kb.entries.length} vectors, ${dimensions} dims, model=${MODEL})`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
