import { describe, expect, it } from "vitest";
import { toDirectory } from "./mappers.ts";

describe("toDirectory", () => {
	const dir = { path: "/home/me", name: "me", isGitRepo: false };

	it("passes on a folder that only leads to an allowed one", () => {
		expect(toDirectory({ ...dir, leadsToRoot: true })).toEqual({ ...dir, leadsToRoot: true });
	});

	it("leaves the mark off an ordinary folder, as an older galopin does", () => {
		expect(toDirectory(dir)).toStrictEqual(dir);
	});
});
