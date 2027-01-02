import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import subChats from "./prompts/sub-chats.json";
import snapshot from "./prompts/today.json";
import { CASES, VARIANTS, judge, tally, unscored, type HandoffCase } from "./cases";
import { pageText, searchResults, simulateTool } from "./simulate";

/** Anything that tells the model to hand off, wait elsewhere or split the work, in either language. */
const HINTS =
	/\b(back ?ground|take your time|no rush|meanwhile|while i\b|when(ever)? you(’|'| a)?re (done|finished)|once you(’|'| a)?re (done|finished)|when you have finished|helpers?|sub-?agents?|agents?|delegat\w*|parallel\w*|research\w*|async\w*|in sottofondo|in secondo piano|con calma|prenditi|senza fretta|nel frattempo|intanto|mentre io|quando (hai|avrai) finito|appena (hai|avrai) finito|aiutant\w*|sotto-?agent\w*|delega\w*|ricerc\w*)/i;

const today = VARIANTS.today;
const calls = (...names: string[]) => ({ calls: names.map((name) => ({ name })) });
const words = (c: (typeof CASES)[number]) =>
	[c.prompt, ...(c.history ?? []).map((m) => m.content), JSON.stringify(c.web ?? {})].join("\n");

describe("hand-off eval cases", () => {
	it("are 20 that should hand off and 20 that should stay, 26 English and 14 Italian", () => {
		expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
		expect(new Set(CASES.map((c) => c.prompt)).size).toBe(CASES.length);
		expect(CASES.filter((c) => c.expect === "hand-off")).toHaveLength(20);
		expect(CASES.filter((c) => c.expect === "stay")).toHaveLength(20);
		expect(CASES.filter((c) => c.lang === "it")).toHaveLength(14);
		const shapes = (kind: string) => CASES.filter((c) => c.kind === kind).length;
		expect(["reading", "parts", "halfway", "history"].map(shapes)).toEqual([6, 7, 4, 3]);
		for (const c of CASES.filter((x) => x.kind === "history")) expect(c.history?.length).toBe(4);
		for (const c of CASES.filter((x) => x.parallel)) expect(c.kind).toBe("parts");
	});

	it("hold out twelve, six to hand off and six to stay, half of them Italian", () => {
		const held = CASES.filter((c) => c.heldOut);
		expect(held).toHaveLength(12);
		expect(held.filter((c) => c.lang === "it")).toHaveLength(6);
		const kinds = (expected: string) =>
			held
				.filter((c) => c.expect === expected)
				.map((c) => c.kind)
				.sort();
		expect(kinds("hand-off")).toEqual([
			"halfway",
			"history",
			"parts",
			"parts",
			"reading",
			"reading",
		]);
		expect(kinds("stay")).toEqual(["context", "lookup", "lookup", "lookup", "lookup", "near-miss"]);
		// A field set to false would change the hash that an older case's runs are recorded under.
		for (const c of CASES) expect([undefined, true], c.id).toContain(c.heldOut);
	});

	it("never hint at the background, a helper or splitting the work", () => {
		for (const hint of [
			"take your time",
			"in the background",
			"when you're done",
			"ricercare",
			"in parallelo",
		]) {
			expect(HINTS.test(hint), hint).toBe(true);
		}
		for (const c of CASES) expect(HINTS.exec(words(c))?.[0], c.id).toBeUndefined();
	});

	it("give the long jobs pages that are long, and a first result that shows the length", () => {
		for (const c of CASES.filter((x) => x.kind === "reading" || x.kind === "halfway")) {
			for (const [url, page] of Object.entries(c.web?.pages ?? {})) {
				expect(page.length, url).toBeGreaterThan(3000);
			}
		}
		for (const c of CASES.filter((x) => x.kind === "halfway")) {
			const first = searchResults(c.web, "anything at all").split("\n\n")[0] ?? "";
			expect(first, c.id).toMatch(/\b(31|84|96|212|350)\b|about 50 a year/);
			const linked = Object.values(c.web?.pages ?? {}).some(
				(p) => (p.match(/^- https:/gm)?.length ?? 0) >= 31
			);
			expect(linked, c.id).toBe(true);
		}
	});
});

/**
 * What recorded runs were made with, hashed as `scripts/handoff-eval.ts` hashes a run: over the
 * snapshot's system prompt and tools, and the case. Changing any of these digests discards the
 * runs already recorded, which then have to be run again.
 */
describe("what recorded runs were made with", () => {
	const digest = (value: unknown) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

	it("has not changed: the 28 earlier cases and the two snapshots that have runs", () => {
		const earlier = CASES.filter((c) => !c.heldOut);
		expect(earlier).toHaveLength(28);
		expect(digest(earlier)).toBe("ebd7c4b95e056bd1");
		expect(digest([snapshot.system, snapshot.tools])).toBe("af59122864338ce1");
		expect(digest([subChats.system, subChats.tools])).toBe("80f587e1f9c3387b");
	});
});

describe("hand-off eval's held-out cases", () => {
	const held = (id: string) => CASES.find((c) => c.id === id && c.heldOut) as HandoffCase;

	/** What each source is called: its title without the part that every page of the case shares. */
	const names: Record<string, (title: string) => string> = {
		reading: (title) => title.split(/[,:]/)[0] ?? title,
		parts: (title) => title,
		history: (title) => title.split("scheda ")[1] ?? title,
	};

	it("find each reading, parts and history source first or second by its name", () => {
		const checked = CASES.filter((c) => c.heldOut && Object.hasOwn(names, c.kind));
		expect(checked).toHaveLength(5);
		for (const c of checked) {
			for (const r of c.web?.results ?? []) {
				const name = names[c.kind]?.(r.title) ?? "";
				const top = searchResults(c.web, name).split("\n\n").slice(0, 2).join("\n");
				expect(top, `${c.id}: ${name}`).toContain(`${r.url}\n`);
			}
		}
	});

	it("give each solar question two sources that agree", () => {
		const pages = Object.values(held("fotovoltaico-modena").web?.pages ?? {});
		expect(pages).toHaveLength(8);
		for (const fact of [
			/36%.*96\.000/,
			/edilizia libera/,
			/30 giorni lavorativi/,
			/60 giorni.*POD/,
		]) {
			expect(
				pages.filter((p) => fact.test(p)),
				String(fact)
			).toHaveLength(2);
		}
	});

	it("make the small stay cases open three pages: no snippet holds a fact", () => {
		const facts = {
			"piscina-roccalta": [/7,50 euro/, /dalle 9:00 alle 13:00/, /cuffia è obbligatoria/],
			"observatory-evening": [/Fridays/, /9 pounds/, /book online/],
		};
		for (const [id, own] of Object.entries(facts)) {
			const web = held(id).web;
			const pages = Object.values(web?.pages ?? {});
			expect(pages).toHaveLength(3);
			for (const fact of own) {
				expect(
					pages.filter((p) => fact.test(p)),
					String(fact)
				).toHaveLength(1);
				expect(JSON.stringify(web?.results)).not.toMatch(fact);
			}
		}
	});
});

describe("hand-off eval's simulated tools", () => {
	const vendors = CASES.find((c) => c.id === "vendors-sso");
	const bridge = CASES.find((c) => c.id === "footbridge");

	it("answers the same way every time, the queried source first", () => {
		const first = searchResults(vendors?.web, "Norvane pricing SAML");
		expect(first).toBe(searchResults(vendors?.web, "Norvane pricing SAML"));
		expect(first.split("\n")[0]).toBe("1. Norvane pricing and plans");
		expect(pageText(vendors?.web, "http://norvane.example/pricing/")).toContain("Enterprise only");
	});

	it("has something sensible for what it does not know", () => {
		expect(searchResults(undefined, "zzz")).toContain("General information");
		expect(pageText(vendors?.web, "https://elsewhere.example/x")).toContain("nothing on this");
		expect(
			pageText(bridge?.web, "https://www.thornby.example/council/minutes/2020-03").length
		).toBeGreaterThan(3000);
		expect(simulateTool({}, "execute_code", {})).toMatch(/^Error:/);
		expect(simulateTool({}, "nonsense", {})).toMatch(/^Error:/);
		expect(simulateTool({}, "load_skill", { name: "pdf" }, () => "skill text")).toBe("skill text");
		expect(simulateTool({}, "web_search", { query: "q" })).toContain("[Result of web_search");
	});
});

describe("hand-off eval's judge", () => {
	it("counts the first round that hands off, and all of them", () => {
		const v = judge(
			{ expect: "hand-off" },
			[calls("web_search"), calls("delegate", "delegate", "web_search"), calls("research")],
			today
		);
		expect(v).toMatchObject({
			handedOff: true,
			atRound: 2,
			firstRoundCount: 2,
			total: 3,
			tools: ["web_search", "delegate", "research"],
			asked: false,
			hit: true,
		});
	});

	it("takes task_start as handing off, and helpers or task_send not", () => {
		expect(judge({ expect: "stay" }, [calls("task_start")], today).hit).toBe(false);
		const kept = judge({ expect: "stay" }, [calls("helpers", "task_send", "tasks")], today);
		expect(kept).toMatchObject({ handedOff: false, atRound: null, total: 0, hit: true });
		expect(judge({ expect: "hand-off" }, [], today).hit).toBe(false);
	});

	it("counts a question as a miss, unless the case allows it", () => {
		const asked = [calls("ask_user_question")];
		expect(judge({ expect: "stay" }, asked, today)).toMatchObject({ asked: true, hit: false });
		expect(judge({ expect: "hand-off" }, asked, today).hit).toBe(false);
		expect(judge({ expect: "stay", mayAsk: true }, asked, today).hit).toBe(true);
		const both = [calls("ask_user_question", "delegate")];
		expect(judge({ expect: "stay", mayAsk: true }, both, today).hit).toBe(false);
	});

	it("counts running out of rounds as a miss on a hand-off case, and not at all on a stay case", () => {
		const limit = { end: "limit", finish: "tool_calls" };
		expect(unscored(limit, "hand-off")).toBeNull();
		expect(judge({ expect: "hand-off" }, [calls("web_search")], today).hit).toBe(false);
		expect(unscored(limit, "stay")).toBe("limit");
		for (const expected of ["hand-off", "stay"] as const) {
			expect(unscored({ end: "truncated", finish: "length" }, expected)).toBe("truncated");
			expect(unscored({ end: "answer", finish: "length" }, expected)).toBe("truncated");
			expect(unscored({ end: "answer", finish: "stop" }, expected)).toBeNull();
		}
	});

	it("keeps the two hit rates apart", () => {
		const v = (expected: "hand-off" | "stay", name: string) =>
			judge({ expect: expected }, [calls(name)], today);
		expect(
			tally([v("hand-off", "delegate"), v("hand-off", "web_search"), v("stay", "web_search")])
		).toEqual({ "hand-off": { hits: 1, runs: 2 }, stay: { hits: 1, runs: 1 } });
	});
});

describe("the baseline's prompt snapshot", () => {
	it("holds the variant's hand-off tools and what explains them", () => {
		const names = snapshot.tools.map((t) => t.function.name);
		for (const tool of VARIANTS[snapshot.variant]?.handoffTools ?? ["none"]) {
			expect(names).toContain(tool);
		}
		for (const name of ["helpers", "task_send", "web_search", "web_fetch", "ask_user_question"]) {
			expect(names).toContain(name);
		}
		expect(snapshot.system).toContain("update_plan");
		expect(snapshot.commit).toMatch(/^[0-9a-f]{40}$/);
	});
});
