import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
	const state = {
		saved: undefined as string | undefined,
		config: { TITLE_MODEL: "", getSaved: (): string | undefined => state.saved },
	};
	return state;
});
vi.mock("#lib/server/config.ts", () => ({ config: state.config }));

import { chosenTitleModel } from "./titleModel";

const catalogue = [
	{ id: "open", name: "open" },
	{ id: "t-1", name: "unsaid" },
];

describe("chosenTitleModel", () => {
	beforeEach(() => {
		state.saved = undefined;
		state.config.TITLE_MODEL = "";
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

	it("is none, so Automatic, for nothing or a model no longer listed", () => {
		expect(chosenTitleModel(catalogue)).toBeUndefined();
		state.saved = "gone";
		expect(chosenTitleModel(catalogue)).toBeUndefined();
		// Saving "automatic" sticks over the environment.
		state.saved = "";
		state.config.TITLE_MODEL = "open";
		expect(chosenTitleModel(catalogue)).toBeUndefined();
	});
});
