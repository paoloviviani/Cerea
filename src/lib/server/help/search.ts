import kbRaw from "./helpKb.json";
import { embedHelpQuery, fuseHelpResults, loadHelpVectors } from "./embeddings";
import type { HelpEntry, HelpKb, HelpSearchResult } from "./types";

const kb = kbRaw as unknown as HelpKb;

/**
 * Common English and Italian stopwords (matching the bilingual spirit of
 * `src/lib/server/knowledge/hybrid.ts`).
 */
const STOP = new Set(
	(
		"a about an and are as at be by can could did do does for from had has have how i if in into is it its " +
		"me my no not of on or our she so than that the their them then there these they this to was we were " +
		"what when where which who whom why will with would you your " +
		"a ad al alla alle allo agli ai anche che chi ci col come con cosa cui da dal dalla dalle dei del della " +
		"delle dello degli di dove e ed era essere gli ha hanno ho i il in io la le lo lui lei loro ma mi mia " +
		"mio ne nel nella nelle nello negli noi non o per perche perché più poi quale quali quando quanto quella " +
		"quelle quello questa queste questo questi se si sono su sua sue suo suoi tra tu tua tuo un una uno " +
		"vi voi"
	).split(" ")
);

function normalize(text: string): string {
	return text
		.normalize("NFD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase();
}

function tokenize(text: string): string[] {
	const out: string[] = [];
	for (const raw of normalize(text).match(/[\p{L}\p{N}][\p{L}\p{N}_\-/]*/gu) ?? []) {
		const cleaned = raw.replace(/[_\-/]+$/u, "");
		if (cleaned.length < 2 && !/\p{N}/u.test(cleaned)) continue;
		if (STOP.has(cleaned)) continue;
		out.push(cleaned);
	}
	return out;
}

interface IndexedEntry {
	entry: HelpEntry;
	normTitle: string;
	normSection: string;
	normCategory: string;
	normText: string;
	titleTokens: Set<string>;
	keywordTokens: Set<string>;
	bodyCounts: Map<string, number>;
	docLength: number;
}

let cachedIndex: IndexedEntry[] | null = null;
let cachedIdf: Map<string, number> | null = null;
let cachedAvgLen = 1;

function buildIndex(): { index: IndexedEntry[]; idf: Map<string, number>; avgLen: number } {
	if (cachedIndex && cachedIdf) {
		return { index: cachedIndex, idf: cachedIdf, avgLen: cachedAvgLen };
	}

	const df = new Map<string, number>();
	let totalLen = 0;

	const index: IndexedEntry[] = kb.entries.map((entry) => {
		const bodyTokens = tokenize(entry.text);
		const bodyCounts = new Map<string, number>();
		for (const t of bodyTokens) {
			bodyCounts.set(t, (bodyCounts.get(t) ?? 0) + 1);
		}
		const titleTokens = new Set(tokenize(`${entry.title} ${entry.headings.join(" ")}`));
		const keywordTokens = new Set(entry.keywords.flatMap((k) => tokenize(k)));

		const unique = new Set([...bodyCounts.keys(), ...titleTokens, ...keywordTokens]);
		for (const t of unique) {
			df.set(t, (df.get(t) ?? 0) + 1);
		}
		totalLen += bodyTokens.length || 1;

		return {
			entry,
			normTitle: normalize(entry.title),
			normSection: normalize(entry.section),
			normCategory: normalize(entry.category),
			normText: normalize(entry.text),
			titleTokens,
			keywordTokens,
			bodyCounts,
			docLength: bodyTokens.length || 1,
		};
	});

	const n = index.length || 1;
	const idf = new Map<string, number>();
	for (const [term, count] of df.entries()) {
		idf.set(term, Math.log(1 + (n - count + 0.5) / (count + 0.5)));
	}

	cachedIndex = index;
	cachedIdf = idf;
	cachedAvgLen = totalLen / n;
	return { index, idf, avgLen: cachedAvgLen };
}

function makeSnippet(text: string, query: string, maxChars = 220): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxChars) return singleLine;
	const normQ = normalize(query.trim());
	const terms = tokenize(query);
	const normText = normalize(singleLine);

	let pos = normQ ? normText.indexOf(normQ) : -1;
	if (pos === -1) {
		for (const t of terms) {
			const hit = normText.indexOf(t);
			if (hit !== -1 && (pos === -1 || hit < pos)) pos = hit;
		}
	}
	if (pos <= 40) return `${singleLine.slice(0, maxChars).trimEnd()}…`;

	const start = Math.max(0, pos - 60);
	const slice = singleLine.slice(start, start + maxChars).trim();
	const prefix = start > 0 ? "…" : "";
	const suffix = start + maxChars < singleLine.length ? "…" : "";
	return `${prefix}${slice}${suffix}`;
}

export function getHelpKbStats() {
	return {
		...kb.stats,
		generatedAt: kb.generatedAt,
		categories: kb.categories,
		components: kb.components ?? [],
		hasVectors: Boolean(loadHelpVectors()),
	};
}

export function getHelpEntryById(id: string): HelpEntry | undefined {
	return kb.entries.find((e) => e.id === id);
}

/**
 * Curated starter entries returned when the Spotlight search box is empty.
 */
export function getStarterHelpEntries(limit = 8): HelpSearchResult[] {
	const preferredIds = [
		"src:shortcuts:guide",
		"src:routes:overview",
		"src:ecosystem:pystino",
		"src:galopin:cli",
		"src:slash:commands",
		"src:tools:builtin",
	];
	const picked: HelpSearchResult[] = [];
	const seen = new Set<string>();

	for (const id of preferredIds) {
		const entry = getHelpEntryById(id);
		if (!entry) continue;
		seen.add(id);
		picked.push({
			...entry,
			score: 100,
			snippet: makeSnippet(entry.text, ""),
		});
	}

	const preferredCategories = ["Overview", "Chat", "Knowledge & projects", "Connectors", "Agents"];
	for (const cat of preferredCategories) {
		if (picked.length >= limit) break;
		const match = kb.entries.find((e) => e.category === cat && !seen.has(e.id));
		if (!match) continue;
		seen.add(match.id);
		picked.push({
			...match,
			score: 50,
			snippet: makeSnippet(match.text, ""),
		});
	}

	return picked.slice(0, limit);
}

/**
 * Fast, deterministic BM25-weighted search over the embedded help knowledge base.
 * Works with zero external database dependencies.
 */
export function searchHelpKb(
	query: string,
	options: { limit?: number; category?: string; component?: string } = {}
): HelpSearchResult[] {
	const limit = Math.min(Math.max(options.limit ?? 10, 1), 30);
	const categoryFilter = options.category?.trim() ? normalize(options.category.trim()) : null;
	const componentFilter = options.component?.trim() ? normalize(options.component.trim()) : null;
	const trimmed = query.trim();

	if (!trimmed) {
		if (!categoryFilter && !componentFilter) return getStarterHelpEntries(limit);
		return kb.entries
			.filter(
				(e) =>
					(!categoryFilter || normalize(e.category) === categoryFilter) &&
					(!componentFilter || normalize(e.component) === componentFilter)
			)
			.slice(0, limit)
			.map((e) => ({ ...e, score: 1, snippet: makeSnippet(e.text, "") }));
	}

	const { index, idf, avgLen } = buildIndex();
	const normQ = normalize(trimmed);
	const terms = tokenize(trimmed);
	const effectiveTerms = terms.length > 0 ? terms : [normQ];

	const k1 = 1.4;
	const b = 0.72;
	const scored: HelpSearchResult[] = [];

	for (const doc of index) {
		if (categoryFilter && doc.normCategory !== categoryFilter) continue;
		if (componentFilter && normalize(doc.entry.component) !== componentFilter) continue;

		let score = 0;

		// Strong phrase boosts for Spotlight instant navigation.
		if (doc.normTitle === normQ) score += 40;
		else if (doc.normTitle.startsWith(normQ)) score += 24;
		else if (doc.normTitle.includes(normQ)) score += 16;

		if (doc.normSection.includes(normQ)) score += 8;
		if (doc.normCategory.includes(normQ)) score += 5;
		if (normalize(doc.entry.component) === normQ) score += 10;
		if (normQ.length >= 4 && doc.normText.includes(normQ)) score += 6;

		// BM25 over body + boosted matches on title/headings/keywords.
		for (const term of effectiveTerms) {
			const weight = idf.get(term) ?? 1.2;
			if (doc.titleTokens.has(term)) score += weight * 3.8;
			if (doc.keywordTokens.has(term)) score += weight * 2.2;
			if (doc.normTitle.includes(term)) score += weight * 1.4;

			const tf = doc.bodyCounts.get(term) ?? 0;
			if (tf > 0) {
				const denom = tf + k1 * (1 - b + (b * doc.docLength) / avgLen);
				score += weight * ((tf * (k1 + 1)) / denom);
			}
		}

		// Mild boost for plain-language user guides when scores are close.
		if (doc.entry.audience === "user") score *= 1.1;

		if (score > 0.5) {
			scored.push({
				...doc.entry,
				score: Number(score.toFixed(3)),
				snippet: makeSnippet(doc.entry.text, trimmed),
				matchMode: "lexical",
			});
		}
	}

	scored.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
	return scored.slice(0, limit);
}

/**
 * Hybrid search: runs BM25 lexical search and, when `helpKb.vectors.json` and
 * an embedding endpoint (Pystino / OpenAI-compatible) are configured, fuses
 * dense cosine similarity with BM25 via Reciprocal Rank Fusion.
 */
export async function searchHelpKbHybrid(
	query: string,
	options: { limit?: number; category?: string; component?: string } = {}
): Promise<HelpSearchResult[]> {
	const limit = Math.min(Math.max(options.limit ?? 10, 1), 30);
	const lexical = searchHelpKb(query, { ...options, limit: Math.max(limit * 4, 30) });
	const trimmed = query.trim();
	if (!trimmed) return lexical.slice(0, limit);

	const vectorsFile = loadHelpVectors();
	if (!vectorsFile) return lexical.slice(0, limit);

	const queryVector = await embedHelpQuery(trimmed);
	if (!queryVector) return lexical.slice(0, limit);

	const categoryFilter = options.category?.trim() ? normalize(options.category.trim()) : null;
	const componentFilter = options.component?.trim() ? normalize(options.component.trim()) : null;
	const pool = kb.entries.filter(
		(e) =>
			(!categoryFilter || normalize(e.category) === categoryFilter) &&
			(!componentFilter || normalize(e.component) === componentFilter)
	);
	return fuseHelpResults(pool, lexical, queryVector, vectorsFile.vectors, limit);
}

/**
 * Formats retrieved passages into a concise context block for LLM RAG prompts
 * and the `search_help` built-in tool.
 */
export function formatHelpContext(results: HelpSearchResult[]): string {
	return results
		.map(
			(r, i) =>
				`[${i + 1}] ${r.title} (${r.category} · route: ${r.route})\n${r.section}\n${r.text}`
		)
		.join("\n\n---\n\n");
}
