import { afterEach, describe, expect, it, vi } from "vitest";
import { ownSkills } from "./skillsApi.ts";

afterEach(() => vi.unstubAllGlobals());

describe("saving a skill", () => {
	it("names the limit of a SKILL.md that is too long", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json(
				{
					code: "invalid_request",
					detail: "The request does not match the contract.",
					fields: ["body.content"],
				},
				{ status: 400 }
			)
		);

		await expect(ownSkills.create("x")).rejects.toThrow(
			"SKILL.md can be at most 100000 characters."
		);
	});
});
