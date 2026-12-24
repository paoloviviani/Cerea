import { describe, expect, it } from "vitest";

import {
	buildPresentedFileRegistry,
	buildPresentedRegistry,
	type PresentedLive,
	copyKey,
	presentedCardKey,
	presentedIdentifier,
	type PresentedCopies,
} from "./presentedArtifacts.ts";
import type { PresentedFile } from "./presentedFile.ts";
import type { AgentArtifact } from "./agentArtifactsApi.ts";

const shown = (over: Partial<PresentedFile> = {}): PresentedFile => ({
	callId: "call_2",
	path: "out/a.md",
	kind: "markdown",
	size: 5,
	revision: "r2",
	...over,
});

const version = (sha: string, over: Record<string, unknown> = {}) => ({
	id: `v-${sha}`,
	callIds: [],
	files: [],
	sha256: sha,
	size: 5,
	type: "text/markdown",
	author: "agent" as const,
	createdAt: "2026-12-20T10:00:00Z",
	revision: "r1",
	shownRevision: "r1",
	callId: "call_1",
	changedSinceShown: false,
	...over,
});

function kept(artifact: AgentArtifact | undefined, over: Partial<PresentedCopies> = {}) {
	return {
		machine: "Studio",
		copies: artifact ? { [artifact.path]: artifact } : {},
		texts: artifact
			? Object.fromEntries(
					artifact.versions.map((v) => [
						copyKey(artifact.id, v.sha256),
						{ text: `text ${v.sha256}` },
					])
				)
			: {},
		notKept: {},
		...over,
	} satisfies PresentedCopies;
}

describe("the registry of what an agent showed", () => {
	it("is one live version without a copy, as before", () => {
		const reg = buildPresentedRegistry([shown()], {
			"out/a.md": { state: "ok", revision: "r2", text: "now" },
		});
		const versions = reg.artifacts.get(presentedIdentifier("out/a.md"))?.versions;
		expect(versions).toHaveLength(1);
		expect(versions?.[0]).toMatchObject({ content: "now", version: 1 });
		expect(versions?.[0].agentOn).toBeUndefined();
		expect(reg.byMessageOp.get(presentedCardKey("call_2"))?.version).toBe(1);
	});

	it("is the copies, each by the agent on the computer, with the card at the copy made for its call", () => {
		const artifact: AgentArtifact = {
			id: "f1",
			path: "out/a.md",
			versions: [
				version("a1"),
				version("b2", { callId: "call_2", shownRevision: "r2", revision: "r2" }),
			],
		};
		const reg = buildPresentedRegistry(
			[shown({ callId: "call_1", revision: "r1" }), shown()],
			{ "out/a.md": { state: "ok", revision: "r2", text: "now" } },
			kept(artifact)
		);
		const versions = reg.artifacts.get(presentedIdentifier("out/a.md"))?.versions ?? [];
		expect(versions.map((v) => [v.version, v.content, v.agentOn])).toEqual([
			[1, "text a1", "Studio"],
			[2, "text b2", "Studio"],
		]);
		expect(reg.byMessageOp.get(presentedCardKey("call_1"))?.version).toBe(1);
		expect(reg.byMessageOp.get(presentedCardKey("call_2"))?.version).toBe(2);
	});

	it("opens a show of the same bytes on the version that stands for it", () => {
		const artifact: AgentArtifact = {
			id: "f1",
			path: "out/a.md",
			versions: [
				version("a1", { callIds: ["call_1", "call_3"] }),
				version("b2", { callId: "call_2", shownRevision: "r2", revision: "r2" }),
			],
		};
		const reg = buildPresentedRegistry(
			[shown({ callId: "call_1", revision: "r1" }), shown(), shown({ callId: "call_3" })],
			{ "out/a.md": { state: "ok", revision: "r2", text: "now" } },
			kept(artifact)
		);
		expect(reg.byMessageOp.get(presentedCardKey("call_3"))?.version).toBe(1);
		expect(reg.byMessageOp.get(presentedCardKey("call_2"))?.version).toBe(2);
	});

	it("says a copy changed since it was shown, and is complete only once its text is read", () => {
		const artifact: AgentArtifact = {
			id: "f1",
			path: "out/a.md",
			versions: [version("a1", { changedSinceShown: true, revision: "r9" })],
		};
		const reg = buildPresentedRegistry(
			[shown({ revision: "r1" })],
			{},
			kept(artifact, { texts: {} })
		);
		const [v] = reg.artifacts.get(presentedIdentifier("out/a.md"))?.versions ?? [];
		expect(v.presented?.state).toBe("changed");
		expect(v.complete).toBe(false);
	});

	it("says a copy whose text could not be read back is unreadable", () => {
		const artifact: AgentArtifact = {
			id: "f1",
			path: "out/a.md",
			versions: [version("a1", { changedSinceShown: true })],
		};
		const reg = buildPresentedRegistry(
			[shown({ revision: "r1" })],
			{},
			kept(artifact, {
				texts: { [copyKey("f1", artifact.versions[0].sha256)]: { text: "", failed: true } },
			})
		);
		const [v] = reg.artifacts.get(presentedIdentifier("out/a.md"))?.versions ?? [];
		expect(v).toMatchObject({ complete: true, presented: { state: "error" } });
	});

	it("offers the computer's current file after the copies only when it is not what the latest copy read", () => {
		const artifact: AgentArtifact = {
			id: "f1",
			path: "out/a.md",
			versions: [version("a1", { revision: "r5" })],
		};
		const same = buildPresentedRegistry(
			[shown({ revision: "r1" })],
			{ "out/a.md": { state: "ok", revision: "r5", text: "same" } },
			kept(artifact)
		);
		expect(same.artifacts.get(presentedIdentifier("out/a.md"))?.versions).toHaveLength(1);
		const newer = buildPresentedRegistry(
			[shown({ revision: "r1" })],
			{ "out/a.md": { state: "ok", revision: "r6", text: "newer" } },
			kept(artifact)
		);
		const versions = newer.artifacts.get(presentedIdentifier("out/a.md"))?.versions ?? [];
		expect(versions.map((v) => [v.version, v.content, v.agentOn])).toEqual([
			[1, "text a1", "Studio"],
			[2, "newer", undefined],
		]);
		// the computer being unreachable or the file gone does not take the copy away
		const offline = buildPresentedRegistry(
			[shown({ revision: "r1" })],
			{ "out/a.md": { state: "error" } },
			kept(artifact)
		);
		expect(offline.artifacts.get(presentedIdentifier("out/a.md"))?.versions).toHaveLength(1);
		expect(
			offline.artifacts.get(presentedIdentifier("out/a.md"))?.versions[0].presented?.state
		).toBeUndefined();
	});

	it("labels the user's own edit as theirs, not the agent's, and offers no second current file after it (ADR 0150 item 4)", () => {
		const artifact: AgentArtifact = {
			id: "f1",
			path: "out/a.md",
			versions: [
				version("a1"),
				version("u2", {
					author: "user",
					callId: undefined,
					shownRevision: undefined,
					revision: "r2",
				}),
			],
		};
		const reg = buildPresentedRegistry(
			[shown()],
			// the computer's file is what the user's save wrote
			{ "out/a.md": { state: "ok", revision: "r2", text: "text u2" } },
			kept(artifact)
		);
		const versions = reg.artifacts.get(presentedIdentifier("out/a.md"))?.versions ?? [];
		expect(versions).toHaveLength(2);
		expect(versions[0]).toMatchObject({ agentOn: "Studio" });
		expect(versions[0].author).toBeUndefined();
		expect(versions[1].author).toBe("user");
		expect(versions[1].agentOn).toBeUndefined();
	});

	it("marks the file that could not be kept, for this call only", () => {
		const live = { "out/a.md": { state: "ok" as const, revision: "r2", text: "now" } };
		const reg = buildPresentedRegistry(
			[shown()],
			live,
			kept(undefined, { notKept: { "out/a.md": { callId: "call_2" } } })
		);
		expect(reg.artifacts.get(presentedIdentifier("out/a.md"))?.versions[0].presented?.notKept).toBe(
			true
		);
		const older = buildPresentedRegistry(
			[shown()],
			live,
			kept(undefined, { notKept: { "out/a.md": { callId: "call_1" } } })
		);
		expect(
			older.artifacts.get(presentedIdentifier("out/a.md"))?.versions[0].presented?.notKept
		).toBeUndefined();
	});
});

describe("a shown file with the computer offline", () => {
	const version = (live: Record<string, PresentedLive>, offline: boolean) =>
		buildPresentedRegistry([shown()], live, kept(undefined), offline).artifacts.get(
			presentedIdentifier("out/a.md")
		)?.versions[0];

	it("says so when it was never read, rather than that it is being read", () => {
		const cases: Record<string, PresentedLive>[] = [
			{},
			{ "out/a.md": { state: "ok", revision: "r1" } },
		];
		for (const live of cases) {
			expect(version(live, true)).toMatchObject({
				complete: true,
				presented: { state: "offline" },
			});
		}
		expect(version({ "out/a.md": { state: "ok", revision: "r1" } }, false)?.complete).toBe(false);
	});

	it("keeps what was read before", () => {
		const read = version({ "out/a.md": { state: "ok", revision: "r1", text: "# A" } }, true);
		expect(read?.content).toBe("# A");
		expect(read?.presented?.state).not.toBe("offline");
	});
});

describe("the file artifacts of what an agent showed", () => {
	it("holds a copied Office file, image or pdf by its path, and nothing for a file with no copy", () => {
		const docx = shown({ path: "out/m.docx", kind: "file" });
		const png = shown({ callId: "c3", path: "out/p.png", kind: "image" });
		const artifact: AgentArtifact = {
			id: "f9",
			path: "out/m.docx",
			versions: [version("d1", { size: 99 })],
		};
		const reg = buildPresentedFileRegistry([docx, png, shown()], kept(artifact));
		expect([...reg.artifacts.keys()]).toEqual(["out/m.docx"]);
		expect(reg.artifacts.get("out/m.docx")?.versions[0]).toMatchObject({
			name: "out/m.docx",
			sha256: "d1",
			size: 99,
			version: 1,
			uploaded: true,
		});
	});
});
