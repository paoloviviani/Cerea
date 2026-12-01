import { describe, expect, it } from "vitest";
import {
	describeChildGone,
	describeRenderGone,
	describeUnresponsive,
	safeUrl,
} from "../src/main/processGone.ts";

describe("process-gone log lines", () => {
	it("names the reason, code, page and panel tab", () => {
		expect(
			describeRenderGone({ reason: "crashed", exitCode: 11 }, "https://a.test/p?token=x#f", "T1")
		).toBe("Renderer gone: reason=crashed exitCode=11 page=https://a.test/p panelTab=T1");
	});
	it("adds the last CDP commands", () => {
		expect(
			describeRenderGone({ reason: "crashed", exitCode: 11 }, "about:blank", "T", [
				"Page.enable",
				"Runtime.enable",
			])
		).toBe(
			"Renderer gone: reason=crashed exitCode=11 page=about:… panelTab=T lastCdp=Page.enable,Runtime.enable"
		);
	});
	it("says when the page is not a panel tab", () => {
		expect(describeRenderGone({ reason: "oom", exitCode: 0 }, "", undefined)).toBe(
			"Renderer gone: reason=oom exitCode=0 page=(none) (not a panel tab)"
		);
	});
	it("names the child process type and service", () => {
		expect(
			describeChildGone({ type: "Utility", reason: "launch-failed", exitCode: 1, name: "network" })
		).toBe("Process gone: type=Utility (network) reason=launch-failed exitCode=1");
		expect(describeChildGone({ type: "GPU", reason: "killed", exitCode: 9 })).toBe(
			"Process gone: type=GPU reason=killed exitCode=9"
		);
	});
	it("reports unresponsive pages", () => {
		expect(describeUnresponsive("http://x.test/a", "T2")).toBe(
			"Page unresponsive: page=http://x.test/a panelTab=T2"
		);
	});
	it("strips credentials and queries", () => {
		expect(safeUrl("https://u:p@h.test/a?q=1")).toBe("https://h.test/a");
		expect(safeUrl("about:blank")).toBe("about:…");
		expect(safeUrl("nonsense")).toBe("(unparsable)");
	});
});
