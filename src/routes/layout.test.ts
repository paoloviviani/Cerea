import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { load } from "./+layout.ts";

// The layout's universal load hides every server field it does not return, so a page reads
// `undefined` and nothing fails.
describe("the root layout's load", () => {
	it("passes on every field of the server load", async () => {
		const source = readFileSync(new URL("./+layout.server.ts", import.meta.url), "utf8");
		const fields = [
			...source.slice(source.lastIndexOf("\n\treturn {")).matchAll(/^\t\t(\w+)[,:]/gm),
		].map((match) => match[1]);
		expect(fields).toContain("codeOwnModels");

		const answer = (input: RequestInfo | URL) => {
			const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
			const body = path.includes("/api/v3/")
				? { items: [], nextCursor: null }
				: path.endsWith("/mcp/servers")
					? []
					: { json: path.endsWith("/models") ? [] : {} };
			return Promise.resolve(Response.json(body));
		};
		const out = (await load({
			fetch: answer,
			url: new URL("http://cerea.test/"),
			data: Object.fromEntries(fields.map((field) => [field, `server:${field}`])),
		} as unknown as Parameters<typeof load>[0])) as Record<string, unknown>;
		// The same answer as the feature flags', which the load spreads in.
		const fromFlags = ["codeAgentsEnabled"];
		expect(
			fields
				.filter((field) => !fromFlags.includes(field))
				.filter((field) => out[field] !== `server:${field}`)
		).toEqual([]);
	});
});
