import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	saved: undefined as string | undefined,
	config: { TITLE_MODEL: "" } as Record<string, string> & {
		getSaved: () => string | undefined;
	},
}));
state.config.getSaved = () => state.saved;
vi.mock("#lib/server/config.ts", () => ({ config: state.config }));

import { allowedForTitles, chosenTitleModel } from "./titleModel";

const catalogue = [
	{ id: "open", name: "open", isPublic: true },
	{ id: "closed", name: "closed", isPublic: false },
	{ id: "t-1", name: "unsaid" },
];

describe("chosenTitleModel", () => {
	beforeEach(() => {
		state.saved = undefined;
		state.config.TITLE_MODEL = "";
	});

	it("excludes only a model the gateway says is not public", () => {
		expect(catalogue.filter(allowedForTitles).map((m) => m.id)).toEqual(["open", "t-1"]);
	});

	it("is the saved choice or TITLE_MODEL, by id or name", () => {
		for (const ref of ["t-1", "unsaid"]) {
			state.saved = ref;
			expect(chosenTitleModel(catalogue)?.id).toBe("t-1");
		}
		state.saved = undefined;
		state.config.TITLE_MODEL = "open";
		expect(chosenTitleModel(catalogue)?.id).toBe("open");
	});

	it("is none, so Automatic, for nothing, a gone model or one that is not public", () => {
		expect(chosenTitleModel(catalogue)).toBeUndefined();
		for (const ref of ["gone", "closed"]) {
			state.saved = ref;
			expect(chosenTitleModel(catalogue)).toBeUndefined();
		}
		// Saving "automatic" sticks over the environment.
		state.saved = "";
		state.config.TITLE_MODEL = "open";
		expect(chosenTitleModel(catalogue)).toBeUndefined();
	});
});
