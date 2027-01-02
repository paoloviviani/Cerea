/**
 * The hand-off eval's prompt snapshot. With `HANDOFF_PROMPT_OUT=<file>` this writes what an ordinary
 * chat sends today, as the `today` snapshot; without it, it only checks. Other variants are derived
 * from that file, not captured from the live chat (`subChatsVariant.spec.ts`). The live prompt may change
 * or drop these tools later: the snapshot is the baseline, so nothing here fails when it does.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import fixture from "#lib/server/documents/capabilities.fixture.json";
import { assemble } from "../__tests__/assemblePrompt";
import { VARIANTS } from "./cases";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const config = vi.hoisted(
	() => ({ CHAT_CODE_TOOL_ENABLED: "true", CHAT_MEMORY_ENABLED: "true" }) as Record<string, string>
);
vi.mock("#lib/server/config.ts", () => ({ config }));
vi.mock("#lib/server/fetching/index.ts", () => ({ rendererConfigured: () => false }));
vi.mock("#lib/server/database.ts", () => ({
	collections: new Proxy(
		{},
		{ get: () => ({ find: () => ({ toArray: async () => [] }), findOne: async () => null }) }
	),
}));
vi.mock("#lib/server/documents/client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/documents/client.ts")>()),
	getCapabilities: vi.fn(async () => fixture),
}));

/** The day `assemblePrompt` states; the search guidance reads the clock, so it is pinned too. */
const SNAPSHOT_DATE = new Date("2026-12-11T10:00:00Z");

describe("hand-off eval prompt", () => {
	it("is the ordinary chat's, with the variant's hand-off tools", async (ctx) => {
		const name = process.env.HANDOFF_VARIANT || "today";
		// Writing another variant here would put today's prompt and tools under its name.
		expect(
			name,
			`this spec writes only "today": "${name}" is derived from it (subChatsVariant.spec.ts)`
		).toBe("today");
		const variant = VARIANTS.today;
		const out = process.env.HANDOFF_PROMPT_OUT;

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(SNAPSHOT_DATE);
		const { definitions, system } = await assemble({ backgroundTasks: true }).finally(() =>
			vi.useRealTimers()
		);
		const offered = definitions.map((d) => d.function.name);
		const missing = variant.handoffTools.filter((tool) => !offered.includes(tool));
		// Once the live chat no longer has these tools there is nothing left to check.
		if (!out && missing.length > 0) ctx.skip();
		expect(missing).toEqual([]);
		expect(system).toContain("update_plan");

		if (!out) return;
		const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
		writeFileSync(
			out,
			JSON.stringify({ variant: name, commit, system, tools: definitions }, null, "\t") + "\n"
		);
	});
});
