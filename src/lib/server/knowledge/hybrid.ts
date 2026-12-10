/**
 * Hybrid retrieval: a keyword list and a vector list, fused by rank.
 *
 * Embeddings find paraphrases and miss exact strings (a clause number, an
 * invoice id, a surname); a keyword index does the opposite. Each list is
 * ranked on its own scale (a cosine, a cover-density score), so the two are
 * combined by *rank*, not by score: Reciprocal Rank Fusion (Cormack, Clarke &
 * Buettcher, SIGIR 2009), `sum(1 / (k + rank))` with k = 60. No weights to tune,
 * no score calibration, and a passage both lists like beats one only one likes.
 *
 * Pure functions only; the SQL lives in `service.ts` / `db.ts`.
 */
import { config } from "$lib/server/config";

/** Cormack et al.'s constant; flattens the head of each list so rank 1 does not dominate. */
export const RRF_K = 60;

/**
 * The operator switch (`CHAT_KNOWLEDGE_HYBRID`): on unless explicitly `"false"`.
 * Off skips the keyword index entirely and searches by vector alone, as before.
 */
export function hybridEnabled(): boolean {
	return config.CHAT_KNOWLEDGE_HYBRID !== "false";
}

/** How many candidates each list contributes for a final `limit`: 4x, within 30..200. */
export function candidateCount(limit: number): number {
	return Math.min(Math.max(limit * 4, 30), 200);
}

export type Match = "vector" | "keyword" | "both";

export type Fused = { id: string; score: number; match: Match };

/**
 * Fuse ranked lists of ids (best first) with Reciprocal Rank Fusion. Ties break
 * by the first list's order, then the second's, so the result is deterministic.
 */
export function fuseRanked(dense: readonly string[], lexical: readonly string[]): Fused[] {
	const table = new Map<string, { score: number; dense: number; lexical: number }>();
	const add = (ids: readonly string[], list: "dense" | "lexical") => {
		ids.forEach((id, index) => {
			const entry = table.get(id) ?? { score: 0, dense: Infinity, lexical: Infinity };
			// A repeated id within one list counts once, at its best rank.
			if (entry[list] !== Infinity) return;
			entry[list] = index;
			entry.score += 1 / (RRF_K + index + 1);
			table.set(id, entry);
		});
	};
	add(dense, "dense");
	add(lexical, "lexical");
	return [...table.entries()]
		.sort(([, a], [, b]) => b.score - a.score || a.dense - b.dense || a.lexical - b.lexical)
		.map(([id, e]) => ({
			id,
			score: e.score,
			match:
				e.dense !== Infinity && e.lexical !== Infinity
					? "both"
					: e.dense !== Infinity
						? "vector"
						: "keyword",
		}));
}

/**
 * Words too common to say anything, in the two languages a deployment here
 * mostly mixes. The `simple` text-search configuration has no stop list, and
 * the keyword query is an OR of terms, so "the", "di" and "che" would match
 * (nearly) every chunk and bury the terms that matter.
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

/** Most terms a query contributes: a pasted paragraph must not become a thousand-term OR. */
const MAX_TERMS = 24;

/**
 * The keyword query for a question, in `websearch_to_tsquery` syntax: its
 * meaningful terms, each quoted (so `14.2`, `INV-2041` and `a/b` stay one
 * token-run), joined by `or`. Quoting also strips any operator the user typed.
 * `null` when nothing meaningful is left, which means "search by vector alone".
 *
 * OR, not the AND `websearch_to_tsquery` gives a bare phrase: a natural
 * question almost never has every word in one passage, and `ts_rank_cd` then
 * ranks the passages that hold more (and closer) terms first.
 */
export function lexicalQuery(question: string): string | null {
	const seen = new Set<string>();
	const terms: string[] = [];
	for (const raw of question.match(/[\p{L}\p{N}][\p{L}\p{N}._/\-@#]*/gu) ?? []) {
		const term = raw.replace(/[._/\-@#]+$/u, "");
		const key = term.toLowerCase();
		if (key.length < 2 && !/\p{N}/u.test(key)) continue;
		if (STOP.has(key) || seen.has(key)) continue;
		seen.add(key);
		terms.push(`"${term}"`);
		if (terms.length >= MAX_TERMS) break;
	}
	return terms.length > 0 ? terms.join(" or ") : null;
}
