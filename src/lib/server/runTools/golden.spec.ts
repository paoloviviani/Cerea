/**
 * Golden responses of the run tool server, shared with the code mode `tools` module in Python
 * (`sandbox/exec-image/tests/test_tools.py` loads the same file). The server writes them; a spec
 * here fails when the committed file is stale, and Python asserts what `tools.call` and
 * `tools.list` return to the model from exactly these answers.
 *
 * Regenerate after a change to the encoding: `UPDATE_GOLDEN=1 npx vitest run --project server
 * src/lib/server/runTools/golden.spec.ts`, and commit the file.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { format, resolveConfig } from "prettier";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { codeRunGrant } from "./grant.ts";
import { createRunToolServer } from "./server.ts";
import type { RunToolOutcome, RunToolView } from "./outcome.ts";

export const GOLDEN_PATH = fileURLToPath(
	new URL("../../../../sandbox/exec-image/tests/fixtures/run_tool_responses.json", import.meta.url)
);

const ok = (text: string, structured?: unknown): RunToolOutcome => ({
	ok: true,
	text,
	...(structured !== undefined ? { structured } : {}),
});
const fail = (
	kind: "unavailable" | "refused" | "declined" | "limit" | "failed"
): RunToolOutcome => ({
	ok: false,
	kind,
	error: `msg ${kind}`,
});

/** Each case: the request the Python client sends, and the outcomes or tools the source holds. */
const CALLS: Record<string, RunToolOutcome> = {
	structured_object: ok("t", { n: 2 }),
	structured_list: ok("t", [1, 2, 3]),
	structured_null: ok("t", null),
	structured_zero: ok("t", 0),
	text_only: ok("plain"),
	error_unavailable: fail("unavailable"),
	error_refused: fail("refused"),
	error_declined: fail("declined"),
	error_limit: fail("limit"),
	error_failed: fail("failed"),
};

const LISTS: Record<string, RunToolView[]> = {
	list_with_parameters: [
		{
			name: "t",
			description: "d",
			parameters: { type: "object", properties: { x: { type: "number" } } },
		},
	],
	list_without_parameters: [{ name: "bare", description: "no schema" }],
	list_empty_parameters: [{ name: "empty", parameters: {} }],
	list_parameters_without_type: [
		{ name: "untyped", parameters: { properties: { x: { type: "string" } } } },
	],
	list_parameters_not_an_object: [{ name: "odd", parameters: null }],
};

async function generate(): Promise<Record<string, { request: unknown; response: unknown }>> {
	const out: Record<string, { request: unknown; response: unknown }> = {};
	let listed: RunToolView[] = [];
	const server = createRunToolServer({
		grant: codeRunGrant({ userId: "u1", conversationId: "c1" }),
		source: {
			list: async () => listed,
			call: async (name) => CALLS[name] ?? fail("failed"),
		},
	});
	for (const name of Object.keys(CALLS)) {
		const request = {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: {} },
		};
		out[name] = { request, response: await server.handle(request) };
	}
	for (const [name, tools] of Object.entries(LISTS)) {
		listed = tools;
		const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
		out[name] = { request, response: await server.handle(request) };
	}
	const request = { jsonrpc: "2.0", id: 1, method: "resources/list" };
	out.jsonrpc_error = { request, response: await server.handle(request) };
	await server.close();
	// Through JSON, as the file holds it.
	return JSON.parse(JSON.stringify(out));
}

describe("golden responses shared with the Python tools module", () => {
	it("are what the server answers now (UPDATE_GOLDEN=1 rewrites the file)", async () => {
		const fresh = await generate();
		if (process.env.UPDATE_GOLDEN) {
			// Written as Prettier formats it, so the repository's format check passes.
			const options = (await resolveConfig(GOLDEN_PATH)) ?? {};
			writeFileSync(
				GOLDEN_PATH,
				await format(JSON.stringify(fresh), { ...options, filepath: GOLDEN_PATH })
			);
		}
		const committed = JSON.parse(readFileSync(GOLDEN_PATH, "utf8"));
		expect(
			committed,
			"sandbox/exec-image/tests/fixtures/run_tool_responses.json is stale: run this spec with UPDATE_GOLDEN=1 and commit it"
		).toEqual(fresh);
	});
});
