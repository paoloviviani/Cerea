import { afterEach, describe, expect, it, vi } from "vitest";

const stat = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());

vi.mock("#lib/codeApi.ts", () => {
	class CodeApiError extends Error {
		constructor(
			message: string,
			readonly status: number
		) {
			super(message);
		}
	}
	return {
		CodeApiError,
		statWorkspaceFile: stat,
		readWorkspaceFile: read,
		workspaceFileDownloadUrl: (_d: string, _w: string, path: string) => `http://dl.test/${path}`,
	};
});

import { PresentedFilesStore } from "./presentedFiles.svelte";
import { AgentEditRefused } from "./agentEdit";
import type { AgentArtifact } from "./agentArtifactsApi";
import type { PresentedFile } from "./presentedFile";

const page: PresentedFile = {
	callId: "c",
	path: "index.html",
	kind: "html",
	size: 10,
	revision: "r1",
};

type Entry = { type: string; size: number; revision?: string; symlink?: object };
function setup(entries: Record<string, Entry>, files: Record<string, string>, html: string) {
	const downloads: string[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	stat.mockImplementation(async (_d: string, _w: string, path: string) => {
		const entry = entries[path] ?? { type: "file", size: 1, revision: "x" };
		return { entry };
	});
	read.mockImplementation(async () => ({
		encoding: "utf-8",
		content: html,
		eof: true,
		length: html.length,
	}));
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const path = url.replace("http://dl.test/", "");
			downloads.push(path);
			signals.push(init?.signal ?? undefined);
			return new Response(files[path] ?? "");
		})
	);
	return { downloads, signals };
}

afterEach(() => {
	vi.unstubAllGlobals();
	stat.mockReset();
	read.mockReset();
});

describe("PresentedFilesStore", () => {
	it("leaves a link to the in-order read instead of fetching it ahead", async () => {
		const { downloads } = setup(
			{
				"index.html": { type: "file", size: 10, revision: "r1" },
				"a.js": { type: "file", size: 3, revision: "ra" },
				"link.js": { type: "symlink", size: 0, symlink: { escapes: false, dangling: false } },
			},
			{ "a.js": "A();", "link.js": "L();" },
			`<script src="link.js"></script><script src="a.js"></script>`
		);
		const store = new PresentedFilesStore("d", "w");
		await store.refresh(page);
		// The link is still read, once, by the bundler's own ask, and its text is inlined.
		expect(downloads.filter((p) => p === "link.js")).toHaveLength(1);
		expect(store.live["index.html"]?.previewHtml).toContain("L();");
		expect(store.live["index.html"]?.previewHtml).toContain("A();");
	});

	it("aborts the page's downloads when the bundle is done", async () => {
		const { signals } = setup(
			{ "index.html": { type: "file", size: 10, revision: "r1" } },
			{ "a.js": "A();" },
			`<script src="a.js"></script>`
		);
		const store = new PresentedFilesStore("d", "w");
		await store.refresh(page);
		expect(signals.length).toBeGreaterThan(0);
		expect(signals.every((s) => s?.aborted === true)).toBe(true);
	});

	it("keeps the text of a file shown again with other content, with many files shown", async () => {
		const entries: Record<string, Entry> = {};
		const file = (path: string, revision = "r1", callId = path): PresentedFile => ({
			callId,
			path,
			kind: "markdown",
			size: 4,
			revision,
		});
		const paths = Array.from({ length: 10 }, (_, i) => `n${i}.md`);
		for (const path of paths) entries[path] = { type: "file", size: 4, revision: "r1" };
		setup(entries, {}, "text");
		const store = new PresentedFilesStore("d", "w");
		const shown = paths.map((path) => file(path));
		await store.sync(shown);
		expect(store.live["n0.md"]).toMatchObject({ state: "ok", text: undefined });
		// Opened, then changed on the computer.
		await store.refresh(shown[0]);
		expect(store.live["n0.md"]?.text).toBe("text");
		entries["n0.md"].revision = "r2";
		// The agent shows another file: the open one is not among the newest, but stays read.
		await store.sync([
			...shown,
			file("n0.md", "r2", "again"),
			...paths.slice(1).map((p) => file(p, "r1", `${p}2`)),
		]);
		expect(store.live["n0.md"]).toMatchObject({ revision: "r2", text: "text" });
	});

	it("tries a file it could not read again when it is shown again", async () => {
		const file = (revision: string): PresentedFile => ({
			callId: revision,
			path: "big.csv",
			kind: "csv",
			size: 50 << 20,
			revision,
		});
		const entries: Record<string, Entry> = {
			"big.csv": { type: "file", size: 50 << 20, revision: "r1" },
		};
		setup(entries, {}, "text");
		const store = new PresentedFilesStore("d", "w");
		await store.refresh(file("r1"));
		expect(store.live["big.csv"]?.state).toBe("error");
		entries["big.csv"].revision = "r2";
		await store.sync([file("r1"), file("r2")]);
		expect(store.live["big.csv"]).toMatchObject({ state: "error", revision: "r2" });
		entries["big.csv"] = { type: "file", size: 4, revision: "r3" };
		await store.sync([file("r1"), file("r2"), file("r3")]);
		expect(store.live["big.csv"]).toMatchObject({ state: "ok", text: "text" });
	});

	it("counts a file shown again as one of the newest, whose text is read ahead", async () => {
		const file = (path: string, callId: string): PresentedFile => ({
			callId,
			path,
			kind: "markdown",
			size: 4,
			revision: "x",
		});
		setup({}, {}, "text");
		const store = new PresentedFilesStore("d", "w");
		const shown = Array.from({ length: 10 }, (_, i) => file(`n${i}.md`, `c${i}`));
		await store.sync([...shown, file("n0.md", "again")]);
		expect(store.live["n0.md"]?.text).toBe("text");
		expect(store.live["n1.md"]?.text).toBeUndefined();
	});

	it("reads a shown link again on a forced refresh, since it has no revision", async () => {
		setup(
			{ "index.html": { type: "symlink", size: 0, symlink: { escapes: false, dangling: false } } },
			{},
			"<p>one</p>"
		);
		const store = new PresentedFilesStore("d", "w");
		await store.refresh(page);
		expect(read).toHaveBeenCalledTimes(1);
		read.mockImplementation(async () => ({
			encoding: "utf-8",
			content: "<p>two</p>",
			eof: true,
			length: 10,
		}));
		await store.refresh(page);
		expect(read).toHaveBeenCalledTimes(2);
		expect(store.live["index.html"]?.text).toBe("<p>two</p>");
	});

	it("reads a kept copy again after a failed read", async () => {
		const sha256 = "a".repeat(64);
		const note: PresentedFile = { ...page, path: "n.md", kind: "markdown" };
		const store = new PresentedFilesStore("d", "w", "s");
		store.copies["n.md"] = {
			id: "f1",
			path: "n.md",
			versions: [{ sha256, id: "v1", callId: "c", files: [] }],
		} as unknown as AgentArtifact;
		const fetched = vi.fn(async () => new Response("down", { status: 502 }));
		vi.stubGlobal("fetch", fetched);
		await store.readCopy(note, sha256);
		expect(Object.values(store.texts)[0]).toMatchObject({ failed: true });
		fetched.mockImplementation(async () => new Response("# back"));
		await store.readCopy(note, sha256);
		expect(Object.values(store.texts)[0]).toEqual({ text: "# back" });
		await store.readCopy(note, sha256);
		expect(fetched).toHaveBeenCalledTimes(2);
		// the address names the version by its id, never by its digest
		expect(String((fetched.mock.calls[0] as unknown[])[0])).toContain(
			"/api/v3/agents/artifacts/f1/versions/v1/content"
		);
	});

	function cerea(artifacts: unknown[] = [], prune?: unknown, postStatus = 200) {
		const posts: Record<string, unknown>[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				if (init?.method === "DELETE") return Response.json(prune);
				if (init?.method === "POST") {
					posts.push(JSON.parse(String(init.body)));
					await new Promise((r) => setTimeout(r, 5));
					if (postStatus !== 200) return new Response("no", { status: postStatus });
					return Response.json({ copied: false, reason: "unavailable" });
				}
				return Response.json({ computerName: "Box", items: artifacts, nextCursor: null });
			})
		);
		return { posts };
	}
	const version = (sha: string, over: Record<string, unknown> = {}) => ({
		id: `v-${sha[0]}`,
		sha256: sha,
		size: 1,
		type: "text/html",
		author: "agent" as const,
		createdAt: "2026-12-20T10:00:00Z",
		changedSinceShown: false,
		callIds: [],
		files: [],
		...over,
	});

	it("keeps exactly the versions the server kept after 'delete older versions'", async () => {
		const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(64));
		cerea([], { deleted: 1, keptShared: 1, keptVersionIds: ["v-a", "v-c"] });
		const store = new PresentedFilesStore("d", "w", "s");
		store.copies["index.html"] = {
			id: "f1",
			path: "index.html",
			versions: [version(a), version(b), version(c)],
		};
		expect(await store.deleteOlder("index.html")).toEqual({ deleted: 1, keptShared: 1 });
		expect(store.copies["index.html"]?.versions.map((v) => v.sha256)).toEqual([a, c]);
	});

	it("copies once per show, not once per path: two shows of a file are two copies, one show is one", async () => {
		const { posts } = cerea();
		stat.mockResolvedValue({ entry: { type: "file", size: 1, revision: "x" } });
		const store = new PresentedFilesStore("d", "w", "s");
		const second = { ...page, callId: "c2", revision: "r2" };
		await Promise.all([
			store.openCopy(page),
			store.openCopy(page),
			store.openCopy(second),
			store.openCopy(second),
		]);
		expect(posts.map((p) => p.callId).sort()).toEqual(["c", "c2"]);
	});

	it("does not ask again for a show the server refused (404), but does for another show", async () => {
		const { posts } = cerea([], undefined, 404);
		stat.mockResolvedValue({ entry: { type: "file", size: 1, revision: "x" } });
		const store = new PresentedFilesStore("d", "w", "s");
		await store.openCopy(page);
		await store.openCopy(page);
		await store.openCopy({ ...page, callId: "c2" });
		expect(posts.map((p) => p.callId)).toEqual(["c", "c2"]);
	});

	it("asks again after a failure that may pass (a 502)", async () => {
		const { posts } = cerea([], undefined, 502);
		stat.mockResolvedValue({ entry: { type: "file", size: 1, revision: "x" } });
		const store = new PresentedFilesStore("d", "w", "s");
		await store.openCopy(page);
		await store.openCopy(page);
		expect(posts).toHaveLength(2);
	});

	it("takes a copy that stands for this show (the same bytes shown again) as the show's own", async () => {
		const { posts } = cerea([
			{
				id: "f1",
				path: "index.html",
				versions: [version("a".repeat(64), { callId: "c0", callIds: ["c0", "c"] })],
			},
		]);
		const store = new PresentedFilesStore("d", "w", "s");
		await store.openCopy(page);
		expect(posts).toEqual([]);
	});
});

describe("PresentedFilesStore.readCopy: a text that is not UTF-8", () => {
	it("reads it lossily for the preview and marks it, so it is never edited and written back", async () => {
		const store = new PresentedFilesStore("d", "w", "s");
		const sha = "a".repeat(64);
		store.copies["t.csv"] = {
			id: "f1",
			path: "t.csv",
			versions: [
				{
					id: "v1",
					sha256: sha,
					size: 8,
					type: "text/csv",
					author: "agent",
					createdAt: "2026-12-21T10:00:00.000Z",
					callIds: [],
					files: [],
					revision: "r1",
					changedSinceShown: false,
				},
			],
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url.includes("/artifacts/f1/")
					? new Response(new Uint8Array([0x4a, 0x6f, 0x73, 0xe9]))
					: new Response("")
			)
		);
		await store.readCopy({ ...page, path: "t.csv", kind: "csv" }, sha);
		expect(store.texts[`f1:${sha}`]).toMatchObject({ lossy: true });
		const held = store.copies["t.csv"];
		if (held) held.versions[0].sha256 = "b".repeat(64);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("Jos\u00e9"))
		);
		await store.readCopy({ ...page, path: "t.csv", kind: "csv" }, "b".repeat(64));
		expect(store.texts[`f1:${"b".repeat(64)}`]).toEqual({ text: "José" });
	});
});

describe("PresentedFilesStore.saveEdit (ADR 0150 item 4)", () => {
	const version = (sha256: string, author: "agent" | "user", revision: string) => ({
		id: `v-${sha256[0]}`,
		sha256,
		size: 4,
		type: "text/markdown",
		author,
		createdAt: "2026-12-21T10:00:00.000Z",
		revision,
		changedSinceShown: false,
		callIds: [],
		files: [],
	});
	const kept = (...versions: ReturnType<typeof version>[]): AgentArtifact => ({
		id: "f1",
		path: "notes.md",
		versions,
	});
	/** The list as the server sends it: the digest is in what only the web page gets. */
	const wire = (artifact: AgentArtifact) => ({
		...artifact,
		versions: artifact.versions.map(({ sha256, ...v }) => ({ ...v, web: { sha256 } })),
	});
	const refusal = (status: number, code: string) => ({
		type: `urn:cerea:error:${code}`,
		title: code,
		detail: code,
		status,
		code,
		requestId: "r",
	});
	const answer = (status: number, body: unknown) =>
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(body, { status }))
		);

	it("writes the edit against the newest copy and takes the server's list as it is", async () => {
		const store = new PresentedFilesStore("d", "w", "s");
		store.copies["notes.md"] = kept(version("a".repeat(64), "agent", "r1"));
		answer(200, {
			saved: true,
			artifact: wire(
				kept(version("a".repeat(64), "agent", "r1"), version("b".repeat(64), "user", "r2"))
			),
		});
		const next = await store.saveEdit("notes.md", "# new", "sess", "v-a");
		expect(next).toBe("v-b");
		const sent = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
		expect(sent).toEqual({ baseVersionId: "v-a", content: "# new", editSession: "sess" });
		expect(vi.mocked(fetch).mock.calls[0][0]).toContain("/api/v3/agents/artifacts/f1/versions");
		expect(store.copies["notes.md"]?.versions.map((v) => v.author)).toEqual(["agent", "user"]);
		// the saved text is the new version's, and the computer's file is that text at its new revision:
		// no second "current file" is offered after the copies
		expect(store.texts[`f1:${"b".repeat(64)}`]).toEqual({ text: "# new" });
		expect(store.live["notes.md"]).toEqual({ state: "ok", revision: "r2", text: "# new" });
	});

	it("shows a conflict as one: the copies stay as they were and the refusal carries its reason", async () => {
		const store = new PresentedFilesStore("d", "w", "s");
		const before = kept(version("a".repeat(64), "agent", "r1"));
		store.copies["notes.md"] = before;
		answer(409, refusal(409, "file_changed"));
		await expect(store.saveEdit("notes.md", "# new", "sess", "v-a")).rejects.toMatchObject(
			{
				name: "AgentEditRefused",
				reason: "conflict",
			}
		);
		expect(store.copies["notes.md"]).toEqual(before);
		expect(store.live["notes.md"]).toBeUndefined();
	});

	it("says offline plainly, and an unknown answer is a failure, never a success", async () => {
		const store = new PresentedFilesStore("d", "w", "s");
		store.copies["notes.md"] = kept(version("a".repeat(64), "agent", "r1"));
		answer(503, refusal(503, "computer_offline"));
		await expect(store.saveEdit("notes.md", "x", "s", "v-a")).rejects.toMatchObject({
			reason: "offline",
		});
		answer(500, { message: "boom" });
		await expect(store.saveEdit("notes.md", "x", "s", "v-a")).rejects.toMatchObject({
			reason: "failed",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Promise.reject(new TypeError("network")))
		);
		await expect(store.saveEdit("notes.md", "x", "s", "v-a")).rejects.toBeInstanceOf(
			AgentEditRefused
		);
	});

	it("guards every save by the base it is given, not by the newest copy: a copy that arrived since is the server's conflict", async () => {
		const store = new PresentedFilesStore("d", "w", "s");
		// v2 (the agent's) arrived after the editor opened on v1
		store.copies["notes.md"] = kept(
			version("a".repeat(64), "agent", "r1"),
			version("c".repeat(64), "agent", "r2")
		);
		answer(409, refusal(409, "file_changed"));
		await expect(store.saveEdit("notes.md", "# new", "sess", "v-a")).rejects.toMatchObject(
			{ reason: "conflict" }
		);
		const sent = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
		expect(sent.baseVersionId).toBe("v-a");
	});

	it("answers the base it was given when nothing changed", async () => {
		const store = new PresentedFilesStore("d", "w", "s");
		store.copies["notes.md"] = kept(version("a".repeat(64), "agent", "r1"));
		answer(200, { saved: false });
		expect(await store.saveEdit("notes.md", "# same", "sess", "v-a")).toBe("v-a");
	});

	it("reads each other refusal of the server as the panel's own reason", async () => {
		const store = new PresentedFilesStore("d", "w", "s");
		store.copies["notes.md"] = kept(version("a".repeat(64), "agent", "r1"));
		for (const [body, reason] of [
			[refusal(403, "forbidden"), "secret"],
			[refusal(413, "file_too_large"), "too_large"],
			[refusal(409, "limit_reached"), "cap"],
			[refusal(422, "unsupported_file_type"), "unsupported"],
			[refusal(403, "refused_by_computer"), "disabled"],
			[refusal(409, "not_supported_by_computer"), "disabled"],
			[{ ...refusal(404, "not_found"), details: { reason: "saving_off" } }, "disabled"],
			[refusal(404, "not_found"), "failed"],
		] as const) {
			answer(body.status, body);
			await expect(store.saveEdit("notes.md", "x", "s", "v-a")).rejects.toMatchObject({ reason });
		}
		answer(200, { saved: true, revision: "r2" });
		await expect(store.saveEdit("notes.md", "x", "s", "v-a")).rejects.toMatchObject({
			reason: "not_recorded",
		});
	});

	it("has nothing to edit without a copy", async () => {
		const store = new PresentedFilesStore("d", "w", "s");
		await expect(store.saveEdit("notes.md", "x", "s", "v-a")).rejects.toMatchObject({
			reason: "unsupported",
		});
	});
});
