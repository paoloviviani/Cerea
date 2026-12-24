import { describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/config.ts", () => ({ config: { getSaved: () => undefined } }));

import { pickTitleModel } from "./titleModel";

const catalogue = [
	{ id: "thinker", name: "thinker", supportsReasoning: true },
	{ id: "plain", name: "plain", supportsReasoning: false },
];

describe("pickTitleModel", () => {
	it("uses the administrator's choice when the catalogue lists it", () => {
		expect(pickTitleModel({ stored: "thinker", env: "x", convModel: "plain", catalogue })).toBe(
			"thinker"
		);
	});
	it("ignores a stored model the catalogue no longer lists", () => {
		expect(pickTitleModel({ stored: "gone", env: undefined, convModel: "plain", catalogue })).toBe(
			"plain"
		);
	});
	it("uses TASK_MODEL when nothing is chosen, matched by id or name", () => {
		const withTask = [...catalogue, { id: "t-1", name: "task" }];
		for (const env of ["t-1", "task"]) {
			expect(pickTitleModel({ stored: null, env, convModel: "thinker", catalogue: withTask })).toBe(
				"t-1"
			);
		}
	});
	it("uses the administrator's choice, then TASK_MODEL, for an own model it cannot find", () => {
		const convModel = "my/gone";
		expect(pickTitleModel({ stored: "plain", env: "thinker", convModel, catalogue })).toBe("plain");
		expect(pickTitleModel({ stored: null, env: "thinker", convModel, catalogue })).toBe("thinker");
	});
	it("picks nothing automatically for an own model it cannot find", () => {
		expect(
			pickTitleModel({ stored: null, env: "", convModel: "my/gone", catalogue })
		).toBeUndefined();
	});
	it("skips a TASK_MODEL the user does not have", () => {
		expect(pickTitleModel({ stored: null, env: "task", convModel: "thinker", catalogue })).toBe(
			"plain"
		);
	});
	it("keeps the conversation's model when the user's list is empty", () => {
		expect(
			pickTitleModel({ stored: "plain", env: "plain", convModel: "thinker", catalogue: [] })
		).toBe("thinker");
	});
	it("does not pick a user's own model for a chat on another one", () => {
		const own = [catalogue[0], { id: "my/own", supportsReasoning: false }];
		expect(pickTitleModel({ stored: null, env: "", convModel: "thinker", catalogue: own })).toBe(
			"thinker"
		);
		expect(pickTitleModel({ stored: null, env: "", convModel: "my/own", catalogue: own })).toBe(
			"my/own"
		);
	});
	it("automatic keeps the conversation's own model when it does not reason", () => {
		expect(pickTitleModel({ stored: null, env: "", convModel: "plain", catalogue })).toBe("plain");
	});
	it("automatic prefers a listed non-reasoning model over a reasoning conversation model", () => {
		expect(pickTitleModel({ stored: null, env: "", convModel: "thinker", catalogue })).toBe(
			"plain"
		);
	});
	it("automatic falls back to the conversation's model when every model reasons", () => {
		expect(
			pickTitleModel({
				stored: null,
				env: "",
				convModel: "thinker",
				catalogue: catalogue.slice(0, 1),
			})
		).toBe("thinker");
	});
	it("automatic prefers a hidden non-reasoning model set aside for tasks", () => {
		const withHidden = [
			...catalogue,
			{ id: "aside", name: "aside", supportsReasoning: false, unlisted: true },
		];
		expect(
			pickTitleModel({ stored: null, env: "", convModel: "plain", catalogue: withHidden })
		).toBe("aside");
		expect(
			pickTitleModel({ stored: null, env: "", convModel: "thinker", catalogue: withHidden })
		).toBe("aside");
	});
	it("automatic ignores a hidden model that reasons", () => {
		const withHidden = [
			{ id: "dim", name: "dim", supportsReasoning: true, unlisted: true },
			...catalogue,
		];
		expect(
			pickTitleModel({ stored: null, env: "", convModel: "plain", catalogue: withHidden })
		).toBe("plain");
	});
	it("a stored choice may be a hidden model", () => {
		const withHidden = [{ id: "aside", name: "aside", unlisted: true }, ...catalogue];
		expect(
			pickTitleModel({ stored: "aside", env: "", convModel: "plain", catalogue: withHidden })
		).toBe("aside");
	});
});
