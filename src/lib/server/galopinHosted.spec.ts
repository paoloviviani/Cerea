import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const packaging = resolve(__dirname, "../../../agent/packaging");

describe("the cloud environment's entrypoint", () => {
	it.runIf(process.platform === "linux")(
		"passes agent/packaging/hosted_entrypoint_test.sh",
		() => {
			const out = execFileSync(
				"bash",
				[
					resolve(packaging, "hosted_entrypoint_test.sh"),
					resolve(packaging, "docker-hosted-entrypoint.sh"),
				],
				{ encoding: "utf8" }
			);
			expect(out).toContain("ok 6");
		},
		30_000
	);
});
