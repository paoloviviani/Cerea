import { describe, expect, it } from "vitest";
import { followsOneVersionPerTurn, versionWriteFor } from "./turnVersions";

describe("versionWriteFor: the one place that decides new version or the turn's own", () => {
	it("is a new version when the file has none yet", () => {
		expect(versionWriteFor(undefined, { turnId: "t1" })).toBe("new");
	});

	it("updates the version the same turn made", () => {
		expect(versionWriteFor({ turnId: "t1" }, { turnId: "t1" })).toBe("update-in-turn");
	});

	it("is a new version in another turn (a regenerate is another message)", () => {
		expect(versionWriteFor({ turnId: "t1" }, { turnId: "t2" })).toBe("new");
	});

	it("is a new version when the write has no turn", () => {
		expect(versionWriteFor({ turnId: "t1" }, {})).toBe("new");
	});

	it("never merges into a turn that does not follow the rule (older answers)", () => {
		expect(versionWriteFor({ turnId: "t1", oneVersionPerTurn: false }, { turnId: "t1" })).toBe(
			"new"
		);
	});

	it("never merges a user's write into an assistant turn's version, or the other way round", () => {
		expect(versionWriteFor({ turnId: "t1" }, { turnId: "t1", author: "user" })).toBe("new");
		expect(versionWriteFor({ turnId: "t1", author: "user" }, { turnId: "t1" })).toBe("new");
	});

	it("reads the rule from the message", () => {
		expect(followsOneVersionPerTurn({ oneVersionPerTurn: true })).toBe(true);
		expect(followsOneVersionPerTurn({})).toBe(false);
		expect(followsOneVersionPerTurn(undefined)).toBe(false);
	});
});
