/** `scripts/api-compat.sh` against throwaway repositories: what it does before any comparison. */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../../../../../scripts/api-compat.sh", import.meta.url));
const made: string[] = [];

afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
		cwd,
		encoding: "utf8",
	}).trim();

/** A full clone holding the script, of an origin with two commits. */
function repositories(tag?: string) {
	const root = mkdtempSync(join(tmpdir(), "api-compat-"));
	made.push(root);
	const origin = join(root, "origin");
	const clone = join(root, "clone");
	git(root, "init", "--quiet", "--initial-branch=main", origin);
	git(origin, "commit", "--quiet", "--allow-empty", "-m", "one");
	git(origin, "commit", "--quiet", "--allow-empty", "-m", "two");
	// `file://`, as a plain path would ignore --depth and hide a shallow fetch.
	git(root, "clone", "--quiet", `file://${origin}`, clone);
	if (tag) git(origin, "tag", tag);
	mkdirSync(join(clone, "scripts"));
	copyFileSync(SCRIPT, join(clone, "scripts/api-compat.sh"));
	writeFileSync(join(clone, "scripts/.keep"), "");
	return { origin, clone };
}

const run = (clone: string) =>
	spawnSync("bash", [join(clone, "scripts/api-compat.sh")], { encoding: "utf8" });

describe("api-compat.sh", () => {
	it("passes, saying so, where there is no release tag", () => {
		const { clone } = repositories("not-a-release");
		const result = run(clone);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("No release tag");
	});

	it("fails when the tags cannot be listed", () => {
		const { clone } = repositories();
		git(clone, "remote", "set-url", "origin", `file://${clone}-gone`);
		const result = run(clone);
		expect(result.status).not.toBe(0);
		expect(result.stdout).not.toContain("No release tag");
	});

	it("reads the release without changing the clone", () => {
		const { clone } = repositories("v1.2.3");
		const result = run(clone);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("v1.2.3 has no docs/api/openapi-v3.json");
		expect(git(clone, "rev-parse", "--is-shallow-repository")).toBe("false");
		expect(git(clone, "tag")).toBe("");
		expect(git(clone, "rev-list", "--count", "HEAD")).toBe("2");
	});
});
