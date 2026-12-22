import { describe, it, expect } from "vitest";
import type { Classification } from "../browser/classifier";
import { decide } from "../browser/policy";
import {
	browserRows,
	browserRowName,
	expectedBrowser,
	type BrowserOutcome,
	type BrowserRow,
} from "./decisionTable";

/**
 * The managed browser's gate (`browser/policy.ts`) against the table: the class of an action, the
 * site lists, the Plan · Ask · Allow ceiling and whether anyone can answer. Written before ADR
 * 0154's refactor and kept as its regression.
 */

const RULES = { allow: ["allowed.test"], deny: ["denied.test"] };

function observe(row: BrowserRow): BrowserOutcome {
	const classification: Classification = {
		class: row.cls,
		...(row.reason !== "none" ? { reason: row.reason } : {}),
		...(row.site === "denied-target" ? { targetHost: "denied.test" } : {}),
	};
	const currentHost =
		row.site === "denied-here"
			? "denied.test"
			: row.site === "allow-listed"
				? "allowed.test"
				: "page.test";
	const verdict = decide({
		classification,
		currentHost,
		rules: RULES,
		ceiling: row.ceiling,
		...(row.unattended ? { unattended: true } : {}),
	}).verdict;
	return verdict === "allow" ? "run" : verdict === "ask" ? "card" : "refuse";
}

describe("the browser's approval decision, row by row", () => {
	it.each(browserRows.map((row) => [browserRowName(row), row] as const))("%s", (_n, row) => {
		expect(observe(row)).toBe(expectedBrowser(row));
	});
});
