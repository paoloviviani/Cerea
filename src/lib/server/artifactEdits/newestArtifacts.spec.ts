import { beforeEach, describe, expect, it, vi } from "vitest";
import * as artifacts from "#lib/utils/artifacts.ts";
import { extendNewest, newestArtifacts } from "./branch";

vi.mock("#lib/utils/artifacts.ts", async (original) => {
	const real = await original<typeof artifacts>();
	return { ...real, collectArtifacts: vi.fn(real.collectArtifacts) };
});

const create = (identifier: string, body: string) =>
	`<artifact identifier="${identifier}" type="markdown" title="T">${body}</artifact>`;
const update = (identifier: string, from: string, to: string) =>
	`<artifact identifier="${identifier}" type="update"><old_str>${from}</old_str><new_str>${to}</new_str></artifact>`;
const answer = (id: string, ancestors: string[], content: string) => ({
	id,
	from: "assistant" as const,
	content,
	ancestors,
});
const summary = (messages: Parameters<typeof newestArtifacts>[0]) =>
	Object.fromEntries(
		[...newestArtifacts(messages)].map(([id, a]) => [id, a.versions.map((v) => v.content)])
	);

describe("newestArtifacts", () => {
	beforeEach(() => {
		vi.mocked(artifacts.collectArtifacts).mockClear();
	});

	it("does not collect a branch again when it can only write what is already found", () => {
		const messages = [
			answer("a", [], create("memo", "one")),
			answer("b", [], create("memo", "two")),
			answer("c", [], create("memo", "three")),
		];
		expect(summary(messages)).toEqual({ memo: ["three"] });
		expect(artifacts.collectArtifacts).toHaveBeenCalledTimes(1);
	});

	it("still collects a branch whose update goes to another artifact", () => {
		const messages = [
			answer("o", [], create("other", "text")),
			// No "memo" on this branch: the update lands on "other".
			answer("u", ["o"], update("memo", "text", "text, changed")),
			answer("n", [], create("memo", "new")),
		];
		expect(summary(messages)).toEqual({ memo: ["new"], other: ["text", "text, changed"] });
	});
});

describe("extendNewest", () => {
	it("ends on a tree that loops", () => {
		const messages = [answer("a", ["b"], ""), answer("b", ["a"], "")];
		expect(extendNewest(messages, [messages[0]]).map((m) => m.id)).toEqual(["a", "b"]);
	});
});
