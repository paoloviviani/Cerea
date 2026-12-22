/**
 * The code panel's contract (`#lib/codeContract.ts`) and its routes agree: every entry is served by
 * the route file its path names, with the method it declares, and every route file's method has an
 * entry. The paths the client builds are the paths the routes resolve; the input schemas answer
 * the 400s the routes always answered.
 */
import { describe, expect, it } from "vitest";
import {
	agentsChanges,
	agentsHistory,
	agentsPermissionMode,
	agentsReviewMarks,
	codeEndpoints,
	filesContent,
	filesFind,
	filesGrep,
	filesUploadChunk,
	gitDiff,
	providersModels,
	workspacesArchive,
	workspacesCreate,
	workspacesSuggest,
	type CodeEndpoint,
} from "#lib/codeContract.ts";
import { methodsOf, resolve, routes } from "./forwarder";

const SHA = "a".repeat(64);

/** A value for every path parameter of an entry. */
function sampleParams(entry: CodeEndpoint): Record<string, string> {
	return Object.fromEntries(
		Object.keys(entry.params.shape).map((key) => [
			key,
			key === "sha" ? SHA : key === "provider" ? "acp:@vendor/engine" : `${key}-1`,
		])
	);
}

describe("the code panel contract and its routes", () => {
	it("names every endpoint once", () => {
		const names = codeEndpoints.map((entry) => entry.name);
		expect(new Set(names).size).toBe(names.length);
		expect(names).toHaveLength(71);
	});

	it("is served by the route file each entry names, with its method", () => {
		for (const entry of codeEndpoints) {
			const path = entry.path(sampleParams(entry) as never);
			const match = resolve(`/api/v2/code/${path}`);
			expect(match?.route.file, `${entry.method} ${path}`).toBe(`${entry.routeDir}/+server.ts`);
			expect(methodsOf(match?.route.mod ?? {}), entry.name).toContain(entry.method);
		}
	});

	it("has an entry for every method of every route file", () => {
		const served = routes
			.filter((route) => route.file.includes("v1/"))
			.flatMap((route) =>
				methodsOf(route.mod).map((method) => `${method} ${route.file.replace("/+server.ts", "")}`)
			)
			.sort();
		const declared = codeEndpoints.map((entry) => `${entry.method} ${entry.routeDir}`).sort();
		expect(declared).toEqual(served);
	});

	it("encodes each path segment, a provider id included", () => {
		expect(providersModels.path({ provider: "acp:@vendor/engine" })).toBe(
			"v1/providers/acp%3A%40vendor%2Fengine/models"
		);
	});

	it("answers the 400 a route always answered for a bad query", () => {
		const message = (
			schema: { safeParse(v: unknown): { error?: { issues: { message: string }[] } } },
			v: unknown
		) => schema.safeParse(v).error?.issues[0]?.message;
		expect(message(workspacesSuggest.query, { device: "d", prefix: "x".repeat(1025) })).toBe(
			"Expected ?prefix= with a reasonable length."
		);
		expect(message(filesFind.query, { device: "d", q: "  " })).toBe(
			"Expected ?q= with 1 to 1000 characters."
		);
		expect(message(filesGrep.query, { device: "d", q: "a", glob: "g".repeat(257) })).toBe(
			"That glob is too long."
		);
		expect(message(filesContent.query, { device: "d", offset: "1.5" })).toBe(
			"offset and length must be whole numbers."
		);
		expect(message(filesContent.query, { device: "d", path: "p".repeat(4097) })).toBe(
			"That path is too long."
		);
		expect(message(gitDiff.query, { device: "d" })).toBe("Expected ?path=.");
		expect(message(agentsHistory.query, { device: "d", before: "m", limit: "0" })).toBe(
			"Expected ?limit= between 1 and 500."
		);
		expect(message(agentsHistory.query, { device: "d", limit: "5" })).toBe(
			"Expected ?before= with a message id."
		);
		expect(message(agentsReviewMarks.query, { device: "d" })).toBe("Expected ?turn=.");
		expect(message(agentsChanges.query, { device: "d", messageId: " " })).toBe(
			"Expected ?messageId= to be a message id."
		);
		expect(message(providersModels.query, { device: "d", workspace: "a b" })).toBe(
			"Expected ?workspace= with a workspace id."
		);
		expect(message(filesUploadChunk.query, { device: "d", offset: "-1", uploadId: "u" })).toBe(
			"Expected uploadId and offset."
		);
	});

	it("reads the query's flags and limits as the routes always did", () => {
		expect(gitDiff.query.parse({ device: "d", path: "a", staged: "true" }).staged).toBe(true);
		expect(gitDiff.query.parse({ device: "d", path: "a", staged: "yes" }).staged).toBe(false);
		expect(filesFind.query.parse({ device: "d", q: " a " })).toMatchObject({ q: "a", limit: 50 });
		expect(filesFind.query.parse({ device: "d", q: "a", limit: "900" }).limit).toBe(200);
		expect(filesFind.query.parse({ device: "d", q: "a", limit: "-3" }).limit).toBe(50);
		expect(filesGrep.query.parse({ device: "d", q: "a" })).toMatchObject({
			regex: false,
			case: false,
			limit: 200,
		});
		// A chunk's missing offset is zero, as `Number(null)` always made it.
		expect(filesUploadChunk.query.parse({ device: "d", uploadId: "u" }).offset).toBe(0);
	});

	it("keeps the bodies' own checks", () => {
		expect(workspacesCreate.body.safeParse({ path: "relative" }).success).toBe(false);
		expect(workspacesCreate.body.safeParse({ path: "/abs" }).success).toBe(true);
		expect(agentsPermissionMode.body.safeParse({ mode: "maybe" }).success).toBe(false);
		expect(workspacesArchive.bodyDefault).toEqual({});
	});
});
