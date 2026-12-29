#!/usr/bin/env node
/**
 * Quick CLI to interrogate Cerea's embedded help knowledge base directly from the terminal.
 *
 * Usage:
 *   node scripts/query-help-kb.mjs "how does galopin pair?"
 *   node scripts/query-help-kb.mjs "embeddings" --component pystino --limit 5
 *   node scripts/query-help-kb.mjs --stats
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const KB_FILE = resolve(HERE, "../src/lib/server/help/helpKb.json");

const STOP = new Set(
	(
		"a about an and are as at be by can could did do does for from had has have how i if in into is it its " +
		"me my no not of on or our she so than that the their them then there these they this to was we were " +
		"what when where which who whom why will with would you your " +
		"a ad al alla alle allo agli ai anche che chi ci col come con cosa cui da dal dalla dalle dei del della " +
		"delle dello degli di dove e ed era essere gli ha hanno ho i il in io la le lo lui lei loro ma mi mia " +
		"mio ne nel nella nelle nello negli noi non o per perche perché più poi quale quali quando quanto quella " +
		"quelle quello questa queste questo questi se si sono su sua sue suo suoi tra tu tua tuo un una uno vi voi"
	).split(" ")
);

const norm = (s) => s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
const tokenize = (s) =>
	(norm(s).match(/[\p{L}\p{N}][\p{L}\p{N}_\-/]*/gu) ?? [])
		.map((t) => t.replace(/[_\-/]+$/u, ""))
		.filter((t) => (t.length >= 2 || /\p{N}/u.test(t)) && !STOP.has(t));

const args = process.argv.slice(2);
const kb = JSON.parse(readFileSync(KB_FILE, "utf8"));

if (args.includes("--stats") || args.length === 0) {
	console.log("Cerea Help KB stats:", kb.stats);
	console.log("Components:", kb.components.join(", "));
	console.log("Categories:", kb.categories.join(", "));
	console.log('\nUsage: node scripts/query-help-kb.mjs "<query>" [--component <name>] [--limit <n>]');
	process.exit(0);
}

let component = null;
let limit = 6;
const queryParts = [];
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--component" && args[i + 1]) {
		component = norm(args[++i]);
	} else if (args[i] === "--limit" && args[i + 1]) {
		limit = Math.max(1, Math.min(20, Number(args[++i]) || 6));
	} else {
		queryParts.push(args[i]);
	}
}

const query = queryParts.join(" ").trim();
const qNorm = norm(query);
const terms = tokenize(query);

const scored = kb.entries
	.filter((e) => !component || norm(e.component) === component)
	.map((e) => {
		const titleN = norm(e.title);
		const textN = norm(e.text);
		const kwN = e.keywords.map(norm);
		let score = 0;
		if (titleN === qNorm) score += 40;
		else if (titleN.startsWith(qNorm)) score += 24;
		else if (titleN.includes(qNorm)) score += 16;
		if (norm(e.component) === qNorm) score += 10;
		if (textN.includes(qNorm) && qNorm.length >= 4) score += 8;
		for (const t of terms) {
			if (titleN.includes(t)) score += 6;
			if (kwN.includes(t)) score += 4;
			if (textN.includes(t)) score += 2;
		}
		if (e.audience === "user") score *= 1.1;
		return { entry: e, score };
	})
	.filter((x) => x.score > 0)
	.sort((a, b) => b.score - a.score)
	.slice(0, limit);

if (scored.length === 0) {
	console.log(`No matches for "${query}"`);
	process.exit(0);
}

console.log(`Top ${scored.length} results for "${query}"${component ? ` (component=${component})` : ""}:\n`);
for (const [idx, { entry, score }] of scored.entries()) {
	const snippet = entry.text.replace(/\s+/g, " ").trim().slice(0, 180);
	console.log(`${idx + 1}. [${entry.component}] ${entry.title} (score=${score.toFixed(1)}, route=${entry.route})`);
	console.log(`   ${entry.source} · ${entry.section}`);
	console.log(`   ${snippet}…\n`);
}
