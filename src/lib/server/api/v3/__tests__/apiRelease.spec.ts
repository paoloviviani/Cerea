/** How the contract's file reaches a release, and when CI checks it (ADR 0169, section 2). */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../../../../", import.meta.url));
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const made: string[] = [];

afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repository with a tag, and a `gh` that records what it was asked and keeps the upload. */
function release(files: Record<string, string>) {
	const root = mkdtempSync(join(tmpdir(), "api-assets-"));
	made.push(root);
	const repo = join(root, "repo");
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "gh"),
		`#!/bin/sh\necho "$@" >>"${root}/calls"\nfor last; do :; done\ncp "$last" "${root}/uploaded"\n`
	);
	chmodSync(join(bin, "gh"), 0o755);
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
			cwd: repo,
		});
	mkdirSync(join(repo, "docs/api"), { recursive: true });
	git("init", "--quiet");
	for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
	git("add", "-A");
	git("commit", "--quiet", "--allow-empty", "-m", "release");
	git("tag", "v1.2.3");
	// What is attached is the file at the tag, not the working tree's.
	writeFileSync(join(repo, "docs/api/openapi-v3.json"), "later");
	const result = spawnSync("bash", [join(ROOT, "scripts/release/api-assets.sh"), "v1.2.3"], {
		cwd: repo,
		encoding: "utf8",
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CEREA_REPO: "o/r" },
	});
	const file = (name: string) => {
		try {
			return readFileSync(join(root, name), "utf8");
		} catch {
			return null;
		}
	};
	return { result, calls: file("calls"), uploaded: file("uploaded") };
}

describe("the release's OpenAPI file", () => {
	it("is attached as committed at the tag", () => {
		const { result, calls, uploaded } = release({ "docs/api/openapi-v3.json": "tagged" });
		expect(result.status, result.stderr).toBe(0);
		expect(calls).toContain("release upload -R o/r v1.2.3 --clobber");
		expect(calls).toContain("openapi-v3.json");
		expect(uploaded).toBe("tagged");
	});

	it("is skipped for a tag without it", () => {
		const { result, calls } = release({});
		expect(result.status, result.stderr).toBe(0);
		expect(calls).toBeNull();
	});

	it("is attached by release.sh once the release exists", () => {
		const script = read("scripts/release/release.sh");
		expect(script.indexOf('scripts/release/api-assets.sh "$T"')).toBeGreaterThan(
			script.indexOf("gh release create")
		);
	});
});

describe("CI and the contract", () => {
	const workflow = parse(read(".github/workflows/ci.yml"));

	/** GitHub's `paths`: the last pattern that matches a file decides; one file left runs CI. */
	const runsFor = (patterns: string[], files: string[]) =>
		files.some((file) =>
			patterns.reduce((included, pattern) => {
				const not = pattern.startsWith("!");
				const glob = not ? pattern.slice(1) : pattern;
				const hit = glob === "**" || matchesGlob(file, glob);
				return hit ? !not : included;
			}, false)
		);

	it.each(["push", "pull_request"])("runs for the contract alone, on %s", (event) => {
		const { paths } = workflow.on[event];
		expect(runsFor(paths, ["docs/api/openapi-v3.json"])).toBe(true);
		for (const file of ["docs/api/other.json", "docs/a.md", "README.md", "src/a.md", "kit/a.sh"]) {
			expect(runsFor(paths, [file]), file).toBe(false);
		}
		for (const file of ["src/app.d.ts", ".github/workflows/ci.yml", "package.json"]) {
			expect(runsFor(paths, [file]), file).toBe(true);
		}
	});

	it("compares it in a job of its own, apart from the tests", () => {
		const running = Object.entries(workflow.jobs as Record<string, { steps: { run?: string }[] }>)
			.filter(([, job]) => job.steps.some((step) => step.run?.includes("api-compat.sh")))
			.map(([name]) => name);
		expect(running).toEqual(["api-compat"]);
	});
});
