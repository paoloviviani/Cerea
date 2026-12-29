import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RRF_K, fuseRanked } from "#lib/server/knowledge/hybrid.ts";
import type { HelpEntry, HelpSearchResult } from "./types";

interface VectorFile {
	model: string;
	dimensions: number;
	generatedAt: string;
	vectors: Record<string, number[]>;
}

const VECTORS_PATH = resolve(process.cwd(), "src/lib/server/help/helpKb.vectors.json");

let cachedVectors: VectorFile | null | undefined;

export function loadHelpVectors(): VectorFile | null {
	if (cachedVectors !== undefined) return cachedVectors;
	if (!existsSync(VECTORS_PATH)) {
		cachedVectors = null;
		return null;
	}
	try {
		const raw = readFileSync(VECTORS_PATH, "utf8");
		cachedVectors = JSON.parse(raw) as VectorFile;
		return cachedVectors;
	} catch {
		cachedVectors = null;
		return null;
	}
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
	const len = Math.min(a.length, b.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i++) {
		dot += a[i] * b[i];
		normA += a[i] * a[i];
		normB += b[i] * b[i];
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	return denom === 0 ? 0 : dot / denom;
}

/**
 * Calls an OpenAI-compatible / Pystino `/v1/embeddings` endpoint for the query text
 * when configured via `HELP_EMBED_URL` / `OPENAI_BASE_URL` and `HELP_EMBED_MODEL`.
 */
export async function embedHelpQuery(query: string): Promise<number[] | null> {
	const vectors = loadHelpVectors();
	if (!vectors) return null;

	const baseUrl = (process.env.HELP_EMBED_URL || process.env.OPENAI_BASE_URL || "").replace(
		/\/+$/,
		""
	);
	const apiKey = process.env.HELP_EMBED_API_KEY || process.env.OPENAI_API_KEY || "";
	const model = process.env.HELP_EMBED_MODEL || vectors.model;
	if (!baseUrl || !model) return null;

	try {
		const res = await fetch(`${baseUrl}/embeddings`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
			},
			body: JSON.stringify({ model, input: query }),
			signal: AbortSignal.timeout(4000),
		});
		if (!res.ok) return null;
		const body = (await res.json()) as { data?: { embedding?: number[] }[] };
		const embedding = body.data?.[0]?.embedding;
		return Array.isArray(embedding) ? embedding : null;
	} catch {
		return null;
	}
}

/**
 * Fuses BM25 lexical results with vector cosine similarity results using
 * Reciprocal Rank Fusion (`fuseRanked` from `src/lib/server/knowledge/hybrid.ts`).
 */
export function fuseHelpResults(
	entries: HelpEntry[],
	lexicalResults: HelpSearchResult[],
	queryVector: number[],
	vectors: Record<string, number[]>,
	limit: number
): HelpSearchResult[] {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const lexicalById = new Map(lexicalResults.map((r) => [r.id, r]));

	const denseRanked = entries
		.filter((e) => Array.isArray(vectors[e.id]))
		.map((e) => ({ id: e.id, sim: cosineSimilarity(queryVector, vectors[e.id]) }))
		.sort((a, b) => b.sim - a.sim)
		.slice(0, Math.max(limit * 4, 30))
		.map((r) => r.id);

	const fused = fuseRanked(
		denseRanked,
		lexicalResults.map((r) => r.id)
	);

	return fused
		.slice(0, limit)
		.map((item) => {
			const entry = byId.get(item.id);
			if (!entry) return null;
			const lex = lexicalById.get(item.id);
			return {
				...entry,
				score: Number((item.score * (RRF_K + 1)).toFixed(4)),
				snippet: lex?.snippet ?? entry.text.replace(/\s+/g, " ").trim().slice(0, 220),
				matchMode:
					item.match === "both" ? "hybrid" : item.match === "vector" ? "vector" : "lexical",
			} satisfies HelpSearchResult;
		})
		.filter((r): r is HelpSearchResult => r !== null);
}
