import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { page as browserPage } from "vitest/browser";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import AgentView from "./AgentView.svelte";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import { CodeApiError } from "#lib/codeApi.ts";
import { clearTranscripts } from "#lib/stores/agentTranscriptCache.ts";

/**
 * An agent shows the user a file (`show_user`): the transcript carries a card
 * made by the chat's own ArtifactCard / FileArtifactCard, and a click opens the
 * chat's own ArtifactPanel beside it. The machine is a fake: a stream the test
 * opens with frames, and a files API answering stat / read / download.
 */
const fake = vi.hoisted(() => ({
	frames: [] as unknown[],
	release: null as null | (() => void),
	/** path -> what the computer holds now (absent: no such file). */
	files: {} as Record<string, { revision: string; text?: string; size?: number } | undefined>,
	stats: [] as string[],
	reads: [] as string[],
	/** Frames the mocked stream yields after its history (the live tail). */
	live: [] as unknown[],
	wake: null as null | (() => void),
	/** The computer's files API refuses everything (it dropped off). */
	down: false,
}));

/** Cerea's side of agent artifacts: the copies it keeps and what its routes answer. */
const cerea = vi.hoisted(() => ({
	machine: "Box",
	list: [] as unknown[],
	posts: [] as Record<string, unknown>[],
	answer: null as unknown,
	bodies: {} as Record<string, string>,
	served: [] as string[],
	prunes: [] as string[],
	/** The bodies posted to an artifact's edit route, and what it answers (status, JSON). */
	edits: [] as Record<string, unknown>[],
	editAnswer: { status: 200, body: {} } as { status: number; body: unknown },
}));

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/codeAgentStream.ts", () => ({
	agentStreamUrl: () => "",
	async *codeAgentStream(_device: string, _agent: string, signal: AbortSignal) {
		await new Promise<void>((resolve) => {
			fake.release = resolve;
			signal.addEventListener("abort", () => resolve());
		});
		for (const frame of fake.frames) yield frame as AgentStreamUpdate;
		yield { type: "historyDone" } as AgentStreamUpdate;
		while (!signal.aborted) {
			while (fake.live.length > 0) yield fake.live.shift() as AgentStreamUpdate;
			await new Promise<void>((resolve) => {
				fake.wake = resolve;
				signal.addEventListener("abort", () => resolve());
			});
		}
	},
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("#lib/codeApi.ts")>();
	return {
		...original,
		getAgent: async () => ({
			agent: {
				id: "a1",
				workspaceId: "w1",
				title: "Build it",
				provider: "opencode",
				state: "idle",
				updatedAt: "2026-12-04T00:00:00Z",
				modeId: null,
				modelId: null,
				permissionMode: "ask",
				parentId: null,
			},
			cwd: "/w",
			enrollmentExpired: false,
		}),
		statWorkspaceFile: async (_d: string, _w: string, path: string) => {
			if (fake.down) throw new original.CodeApiError("offline", 502);
			fake.stats.push(path);
			const f = fake.files[path];
			if (!f) throw new original.CodeApiError("no such path", 404);
			return {
				entry: {
					name: path,
					path,
					type: "file",
					size: f.size ?? f.text?.length ?? 0,
					mtime: "",
					revision: f.revision,
					hidden: false,
					ignored: false,
					redacted: false,
				},
			};
		},
		readWorkspaceFile: async (_d: string, _w: string, path: string) => {
			if (fake.down) throw new original.CodeApiError("offline", 502);
			fake.reads.push(path);
			const f = fake.files[path];
			if (!f) throw new original.CodeApiError("no such path", 404);
			return {
				path,
				revision: f.revision,
				size: f.text?.length ?? 0,
				offset: 0,
				length: f.text?.length ?? 0,
				eof: true,
				kind: "text",
				mime: "text/html",
				encoding: "utf-8",
				content: f.text ?? "",
			};
		},
		workspaceFileDownloadUrl: (_d: string, _w: string, path: string) => `/dl/${path}`,
		listWorkspaces: async () => ({ workspaces: [] }),
		listSubagents: async () => ({ subagents: [] }),
		listProviderModes: async () => ({ modes: [] }),
		listProviderModels: async () => ({ models: [] }),
		getPermissionRules: async () => ({
			mode: "ask",
			rules: [],
			savedApprovals: [],
			ceiling: {},
		}),
	};
});

const PAGE = "<!doctype html><html><body><h1>Quarterly numbers</h1></body></html>";

function presentedFrames(
	over: Partial<{
		path: string;
		kind: string;
		view: string;
		title: string;
		note: string;
		revision: string;
		size: number;
		callId: string;
	}> = {}
): AgentStreamUpdate[] {
	const p = {
		path: "out/report.html",
		kind: "html",
		title: "Quarterly report",
		revision: "r1",
		size: PAGE.length,
		callId: "call_1",
		...over,
	};
	const call = { name: "show_user", parameters: { path: p.path } };
	return [
		{ type: "messageBoundary", role: "user", messageId: "u1" },
		{ type: "user", text: "make me a report" },
		{ type: "messageBoundary", role: "assistant", messageId: "a1" },
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid: p.callId,
			call,
		},
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Result,
			uuid: p.callId,
			result: {
				status: ToolResultStatus.Success,
				call,
				outputs: [
					{ text: `Shown to you: ${p.title} (${p.path})` },
					{
						presented: {
							path: p.path,
							kind: p.kind,
							...(p.view ? { view: p.view } : {}),
							title: p.title,
							note: p.note,
							size: p.size,
							revision: p.revision,
						},
					},
				],
				display: true,
			},
		},
		{ type: MessageUpdateType.Stream, token: "Done, have a look.", partId: "p1" },
		{ type: MessageUpdateType.TurnState, state: "done", serverNow: 0 },
	] as unknown as AgentStreamUpdate[];
}

function mount(showUser = true, pageData: Record<string, unknown> = {}) {
	codeDeviceList.devices = [
		{
			id: "d1",
			name: "Box",
			status: "paired",
			online: true,
			backends: [{ id: "opencode", capabilities: { showUser } }],
			machine: { capabilities: { files: true, fileDownload: true } },
			policy: {},
		},
	] as unknown as typeof codeDeviceList.devices;
	codeDeviceList.loading = false;
	return renderWithApp(
		AgentView,
		{ deviceId: "d1", agentId: "a1", workspaceId: "w1" },
		{ page: { data: { codeFilesEnabled: true, ...pageData } } }
	);
}

/** The computer stops answering after its transcript was loaded (the transcript on screen stays). */
function goOffline() {
	fake.down = true;
}

/** Dispatched on the element: this harness renders the view without the page's own
 * `pointer-events-auto` shell, so a pointer-driven click lands on a `pointer-events-none` root. */
async function press(locator: Parameters<typeof expect.element>[0] & { element(): Element }) {
	await expect.element(locator).toBeVisible();
	(locator.element() as HTMLElement).click();
}

async function arrive(frames: unknown[]) {
	await vi.waitFor(() => expect(fake.release).not.toBeNull());
	fake.frames = frames;
	fake.release?.();
}

beforeEach(async () => {
	fake.frames = [];
	fake.release = null;
	fake.files = { "out/report.html": { revision: "r1", text: PAGE } };
	fake.stats = [];
	fake.reads = [];
	fake.live = [];
	fake.wake = null;
	fake.down = false;
	cerea.machine = "Box";
	cerea.list = [];
	cerea.posts = [];
	cerea.answer = null;
	cerea.bodies = {};
	cerea.served = [];
	cerea.prunes = [];
	cerea.edits = [];
	cerea.editAnswer = { status: 200, body: {} };
	clearTranscripts();
	sidePane.reset();
	await browserPage.viewport(1280, 800);
});

afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
	sidePane.reset();
});

describe("an agent shows the user a page", () => {
	it("renders the chat's own artifact card in the transcript", async () => {
		const screen = await mount();
		await arrive(presentedFrames({ note: "Charts are on the second tab." }));
		const card = screen.getByRole("button", { name: "Open file: Quarterly report" });
		await expect.element(card).toBeVisible();
		await expect
			.element(screen.getByTestId("agent-presented"))
			.toHaveAttribute("data-kind", "html");
		// the kind line of the chat's card, then the agent's note
		await expect.element(card).toMatchTextContent("Web app");
		await expect
			.element(screen.getByTestId("agent-presented-note"))
			.toMatchTextContent("Charts are on the second tab.");
		// the plain tool row gave way to the card, and the answer after it still reads
		await expect.element(screen.getByText("Done, have a look.")).toBeVisible();
		await expect.element(screen.getByText("Shown to you:")).not.toBeInTheDocument();
	});

	it("opens the chat's panel beside the transcript, in a sandbox with no network and no origin", async () => {
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await vi.waitFor(() => expect(sidePane.open).toBe(true));
		expect(sidePane.view).toBe("artifact");
		const frame = await vi.waitUntil(() =>
			document.querySelector<HTMLIFrameElement>('iframe[title="File preview"], aside iframe')
		);
		const sandbox = frame.getAttribute("sandbox") ?? "";
		expect(sandbox).not.toContain("allow-same-origin");
		expect(sandbox).not.toContain("allow-top-navigation");
		await vi.waitFor(() =>
			expect(frame.getAttribute("srcdoc") ?? "").toContain("Quarterly numbers")
		);
		// the srcdoc forbids network (the same CSP the chat's preview carries)
		expect(frame.getAttribute("srcdoc")).toMatch(/connect-src 'none'|default-src 'none'/);
		expect(fake.reads).toEqual(["out/report.html"]);
	});

	it("gets its card when the call arrives live, after the history", async () => {
		const screen = await mount();
		await arrive([]);
		await expect.element(screen.getByText("Ready when you are")).toBeVisible();
		fake.live.push(...presentedFrames().slice(3, 5));
		fake.wake?.();
		await expect
			.element(screen.getByRole("button", { name: "Open file: Quarterly report" }))
			.toBeVisible();
	});

	it("is still there after a reload: the transcript is the computer's, the card is derived from it", async () => {
		const first = await mount();
		await arrive(presentedFrames());
		await expect
			.element(first.getByRole("button", { name: "Open file: Quarterly report" }))
			.toBeVisible();
		await unmountRendered();
		fake.release = null;
		clearTranscripts();
		const second = await mount();
		await arrive(presentedFrames());
		await expect
			.element(second.getByRole("button", { name: "Open file: Quarterly report" }))
			.toBeVisible();
	});

	it("shows nothing new for a galopin without the showUser capability, and breaks nothing", async () => {
		const screen = await mount(false);
		await arrive(presentedFrames());
		await expect.element(screen.getByText("Done, have a look.")).toBeVisible();
		expect(screen.getByTestId("agent-presented").elements()).toHaveLength(0);
		expect(fake.stats).toEqual([]);
	});

	it("says when the file is no longer on the computer, and cannot be opened", async () => {
		fake.files = {};
		const screen = await mount();
		await arrive(presentedFrames());
		const card = screen.getByRole("button", { name: "Open file: Quarterly report" });
		await expect.element(card).toMatchTextContent("No longer on the computer");
		await expect.element(card).toBeDisabled();
	});

	it("says when the file changed since it was shown, and the panel shows the current one", async () => {
		fake.files = {
			"out/report.html": { revision: "r2", text: PAGE.replace("Quarterly", "Annual") },
		};
		const screen = await mount();
		await arrive(presentedFrames({ revision: "r1" }));
		const card = screen.getByRole("button", { name: "Open file: Quarterly report" });
		await expect.element(card).toMatchTextContent("changed since shown");
		await press(card);
		await expect.element(screen.getByTestId("presented-changed")).toBeVisible();
		const frame = await vi.waitUntil(() =>
			document.querySelector<HTMLIFrameElement>("aside iframe")
		);
		await vi.waitFor(() => expect(frame.getAttribute("srcdoc") ?? "").toContain("Annual numbers"));
	});

	it("says so in the panel when the file is too large to read", async () => {
		fake.files = { "out/report.html": { revision: "r1", text: PAGE, size: 50 << 20 } };
		const screen = await mount();
		await arrive(presentedFrames({ revision: "r1" }));
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect.element(screen.getByTestId("presented-unreadable")).toBeVisible();
		expect(document.querySelector("aside")?.textContent).not.toContain("Generating");
	});

	it("says which files a page refers to were not loaded", async () => {
		const withCss =
			'<html><head><link rel="stylesheet" href="style.css"></head><body><img src="https://x.example/a.png"><img src="../up.png">x</body></html>';
		fake.files = { "out/report.html": { revision: "r1", text: withCss } };
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect
			.element(screen.getByTestId("presented-not-loaded"))
			.toMatchTextContent(
				"This page refers to files that were not loaded: out/style.css, https://x.example/a.png, ../up.png."
			);
	});

	it("loads the files a page names, from its folder, into the page it frames", async () => {
		const page =
			'<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Styled</h1></body></html>';
		fake.files = {
			"out/report.html": { revision: "r1", text: page },
			"out/style.css": { revision: "c1", text: "h1{color:red}" },
		};
		vi.stubGlobal("fetch", async (url: string) => {
			const path = String(url).replace("/dl/", "");
			const f = fake.files[path];
			return f ? new Response(f.text ?? "", { status: 200 }) : new Response("no", { status: 404 });
		});
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		const frame = screen.getByTitle("File preview").element() as HTMLIFrameElement;
		await vi.waitFor(() => expect(frame.getAttribute("srcdoc") ?? "").toContain("h1{color:red}"));
		expect(frame.getAttribute("srcdoc")).not.toContain("style.css");
		expect(screen.getByTestId("presented-not-loaded").elements()).toHaveLength(0);
	});

	it("keeps the page's source as it is for the Code tab, and downloads unchanged files once", async () => {
		const page =
			'<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Styled</h1></body></html>';
		fake.files = {
			"out/report.html": { revision: "r1", text: page },
			"out/style.css": { revision: "c1", text: "h1{color:red}" },
		};
		const downloads: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			if (String(url).startsWith("/dl/")) downloads.push(String(url));
			const f = fake.files[String(url).replace("/dl/", "")];
			return f ? new Response(f.text ?? "", { status: 200 }) : new Response("no", { status: 404 });
		});
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		const frame = screen.getByTitle("File preview").element() as HTMLIFrameElement;
		await vi.waitFor(() => expect(frame.getAttribute("srcdoc") ?? "").toContain("h1{color:red}"));
		expect(downloads).toEqual(["/dl/out/style.css"]);
		// the Code tab is the file the agent wrote, not the bundle
		await press(screen.getByRole("button", { name: "Code", exact: true }));
		await expect.element(screen.getByText("Styled")).toBeVisible();
		expect(document.body.textContent).toContain('href="style.css"');
		expect(document.body.textContent).not.toContain("h1{color:red}");
		// opening it again bundles again, from the copy kept for the unchanged revision
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await press(screen.getByRole("button", { name: "Preview", exact: true }));
		await vi.waitFor(() => expect(fake.stats.filter((x) => x === "out/style.css").length).toBe(2));
		expect(downloads).toEqual(["/dl/out/style.css"]);
	});

	it("does not bundle a file bigger than its download turns out to be allowed", async () => {
		const page = '<html><body><img src="big.png"></body></html>';
		fake.files = {
			"out/report.html": { revision: "r1", text: page },
			// the stat says it is small; the download is not
			"out/big.png": { revision: "b1", text: "x", size: 10 },
		};
		vi.stubGlobal("fetch", async () => {
			const body = new Uint8Array(17 << 20);
			return new Response(body, { status: 200 });
		});
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect
			.element(screen.getByTestId("presented-not-loaded"))
			.toMatchTextContent("out/big.png");
	});

	it("shows no such notice for a self-contained page", async () => {
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await vi.waitFor(() => expect(sidePane.open).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(screen.getByTestId("presented-not-loaded").elements()).toHaveLength(0);
	});
});

describe("an agent shows the user other kinds of file", () => {
	it("opens a markdown report and a table in the same panel", async () => {
		fake.files = { "r.md": { revision: "m1", text: "# Findings\n\nAll good." } };
		const screen = await mount();
		await arrive(
			presentedFrames({ path: "r.md", kind: "markdown", title: "Findings", revision: "m1" })
		);
		await press(screen.getByRole("button", { name: "Open file: Findings" }));
		await expect.element(screen.getByText("All good.")).toBeVisible();
	});

	it("covers the empty table of a file it could not read with the reason", async () => {
		fake.files = { "t.csv": { revision: "t1", text: "a,b", size: 50 << 20 } };
		const screen = await mount();
		await arrive(presentedFrames({ path: "t.csv", kind: "csv", title: "Parts", revision: "t1" }));
		await press(screen.getByRole("button", { name: "Open file: Parts" }));
		const note = screen.getByTestId("presented-unreadable");
		await expect.element(note).toBeVisible();
		const box = note.element().getBoundingClientRect();
		const top = document.elementFromPoint(box.x + box.width / 2, box.y + 24);
		expect(top).toBe(note.element());
		expect(box.height).toBeCloseTo(
			note.element().parentElement?.getBoundingClientRect().height ?? 0,
			0
		);
	});

	it("opens a source file as code", async () => {
		fake.files = { "tool.py": { revision: "c1", text: 'print("hello from the agent")' } };
		const screen = await mount();
		await arrive(
			presentedFrames({
				path: "tool.py",
				kind: "file",
				view: "code",
				title: "Tool",
				revision: "c1",
			})
		);
		await press(screen.getByRole("button", { name: "Open file: Tool" }));
		await expect.element(screen.getByText("hello from the agent")).toBeVisible();
		// the chat's Run button runs Python in the browser: not what an agent's file is for
		expect(screen.getByRole("button", { name: "Run code" }).elements()).toHaveLength(0);
	});

	it("opens a source file an older galopin recorded as a plain file, as code with no Run button", async () => {
		fake.files = { "old.py": { revision: "c2", text: 'print("from an older galopin")' } };
		const screen = await mount();
		await arrive(presentedFrames({ path: "old.py", kind: "file", title: "Old", revision: "c2" }));
		await press(screen.getByRole("button", { name: "Open file: Old" }));
		await expect.element(screen.getByText("from an older galopin")).toBeVisible();
		expect(screen.getByRole("button", { name: "Run code" }).elements()).toHaveLength(0);
	});

	it("opens a diagram an older galopin recorded as a plain file, by its extension", async () => {
		fake.files = { "flow.mmd": { revision: "d1", text: "graph TD; A-->B" } };
		const screen = await mount();
		await arrive(
			presentedFrames({ path: "flow.mmd", kind: "file", title: "Flow", revision: "d1" })
		);
		await press(screen.getByRole("button", { name: "Open file: Flow" }));
		const frame = screen.getByTitle("File preview").element() as HTMLIFrameElement;
		await vi.waitFor(() => expect(frame.getAttribute("srcdoc") ?? "").toContain("graph TD"));
	});

	it("a file card nothing could open offers Download, reading the bytes from the computer", async () => {
		const fetched: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				fetched.push(url);
				return new Response(new Uint8Array([37, 80, 68, 70]));
			})
		);
		fake.files = { "out/doc.pdf": { revision: "p1", size: 4 } };
		const screen = await mount();
		await arrive(
			presentedFrames({ path: "out/doc.pdf", kind: "pdf", title: "Doc", revision: "p1", size: 4 })
		);
		await expect.element(screen.getByTestId("file-artifact-card")).toBeVisible();
		await expect.element(screen.getByTestId("file-artifact-card")).toMatchTextContent("doc.pdf");
		// A pdf is kept in Cerea on its first open (ADR 0150 item 3). When no copy could be made, nothing
		// opens and the card offers the computer's own file.
		await expect
			.element(screen.getByRole("button", { name: "Download doc.pdf" }))
			.not.toBeInTheDocument();
		await press(screen.getByRole("button", { name: "Open doc.pdf" }));
		await press(screen.getByRole("button", { name: "Download doc.pdf" }));
		await vi.waitFor(() => expect(fetched).toContain("/dl/out/doc.pdf"));
	});

	it("says a file card's file is gone", async () => {
		fake.files = {};
		const screen = await mount();
		await arrive(
			presentedFrames({ path: "out/doc.pdf", kind: "pdf", title: "Doc", revision: "p1", size: 4 })
		);
		await expect
			.element(screen.getByTestId("file-unavailable"))
			.toMatchTextContent("This file is no longer on the computer.");
		await expect
			.element(screen.getByRole("button", { name: "Download doc.pdf" }))
			.not.toBeInTheDocument();
	});

	it("shows a raster image inline under its card", async () => {
		const png = Uint8Array.from(
			atob(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
			),
			(c) => c.charCodeAt(0)
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(png))
		);
		fake.files = { "out/c.png": { revision: "i1", size: png.length } };
		const screen = await mount();
		await arrive(
			presentedFrames({
				path: "out/c.png",
				kind: "image",
				title: "Chart",
				revision: "i1",
				size: png.length,
			})
		);
		await expect.element(screen.getByRole("img", { name: /c\.png/ })).toBeVisible();
	});

	it("takes nothing a machine claims on trust: a path outside the workspace shows no card", async () => {
		const screen = await mount();
		await arrive(presentedFrames({ path: "../secrets.html" }));
		await expect.element(screen.getByText("Done, have a look.")).toBeVisible();
		expect(screen.getByTestId("agent-presented").elements()).toHaveLength(0);
		expect(CodeApiError).toBeDefined();
	});
});

/** What `/api/v3/agents/artifacts` answers in these tests (and the computer's own downloads). */
function stubCerea() {
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.includes("/api/v3/agents/artifacts")) {
			const { pathname, search } = new URL(url, "http://localhost");
			if (init?.method === "DELETE") {
				cerea.prunes.push(pathname);
				return Response.json({ deleted: 1, keptShared: 1, keptVersionIds: [`v${SHA2}`] });
			}
			if (init?.method === "POST" && pathname.endsWith("/versions")) {
				cerea.edits.push(JSON.parse(String(init.body)));
				return Response.json(cerea.editAnswer.body, { status: cerea.editAnswer.status });
			}
			if (init?.method === "POST") {
				cerea.posts.push(JSON.parse(String(init.body)));
				return Response.json(cerea.answer ?? { copied: false, reason: "unavailable" });
			}
			// /api/v3/agents/artifacts/<id>/versions/<versionId>/content
			const parts = pathname.split("/");
			if (pathname.endsWith("/content")) {
				const sha = parts[7].slice(1);
				cerea.served.push(`${parts[5]}/${sha}${search}`);
				const body =
					cerea.bodies[new URLSearchParams(search).get("file") ?? sha] ?? cerea.bodies[sha];
				return body === undefined ? new Response("gone", { status: 404 }) : new Response(body);
			}
			return Response.json({ computerName: cerea.machine, items: cerea.list, nextCursor: null });
		}
		const path = url.replace("/dl/", "");
		const f = fake.files[path];
		return f ? new Response(f.text ?? "", { status: 200 }) : new Response("no", { status: 404 });
	});
}

const SHA1 = "1".repeat(64);
const SHA2 = "2".repeat(64);

function copyOf(
	path: string,
	versions: Array<{
		sha256: string;
		author?: string;
		callId?: string;
		callIds?: string[];
		revision?: string;
		shownRevision?: string;
		changedSinceShown?: boolean;
		files?: { path: string; size: number }[];
		size?: number;
	}>
) {
	return {
		id: "f1",
		path,
		versions: versions.map(({ sha256, ...v }) => ({
			id: `v${sha256}`,
			web: { sha256 },
			size: 10,
			type: "text/html",
			author: "agent",
			createdAt: "2026-12-20T10:00:00Z",
			revision: "r1",
			shownRevision: "r1",
			changedSinceShown: false,
			callId: "call_1",
			callIds: [],
			files: [],
			...v,
		})),
	};
}

describe("a copy in Cerea of what the agent showed (ADR 0150 item 3)", () => {
	it("copies nothing when the file is shown, and one copy when the user opens it", async () => {
		stubCerea();
		cerea.answer = { copied: true, artifact: copyOf("out/report.html", [{ sha256: SHA1 }]) };
		cerea.bodies[SHA1] = PAGE;
		const screen = await mount();
		await arrive(presentedFrames());
		const card = screen.getByRole("button", { name: "Open file: Quarterly report" });
		await expect.element(card).toBeVisible();
		expect(cerea.posts).toEqual([]);
		await press(card);
		await vi.waitFor(() => expect(cerea.posts).toHaveLength(1));
		expect(cerea.posts[0]).toMatchObject({
			computerId: "d1",
			workspaceId: "w1",
			sessionId: "a1",
			path: "out/report.html",
			callId: "call_1",
		});
		// the kind, the revision shown and the turn are the server's to read, not the browser's
		expect(cerea.posts[0]).not.toHaveProperty("kind");
		expect(cerea.posts[0]).not.toHaveProperty("shownRevision");
		expect(cerea.posts[0]).not.toHaveProperty("turn");
		// the panel then reads the copy back from Cerea
		const frame = screen.getByTitle("File preview").element() as HTMLIFrameElement;
		await vi.waitFor(() =>
			expect(frame.getAttribute("srcdoc") ?? "").toContain("Quarterly numbers")
		);
		expect(cerea.served.some((u) => u.startsWith(`f1/${SHA1}`))).toBe(true);
	});

	it("does not copy again when the copy for this show is already there", async () => {
		stubCerea();
		cerea.list = [copyOf("out/report.html", [{ sha256: SHA1 }])];
		cerea.bodies[SHA1] = PAGE;
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await vi.waitFor(() => expect(cerea.served.length).toBeGreaterThan(0));
		// Only this file: a copy an earlier test's view was still making can land here.
		expect(
			cerea.posts.filter((post) => (post as { path: string }).path === "out/report.html")
		).toEqual([]);
	});

	it("opens a copied page with the computer offline, bundling the files kept with it", async () => {
		const page =
			'<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Styled</h1></body></html>';
		stubCerea();
		cerea.list = [
			copyOf("out/report.html", [{ sha256: SHA1, files: [{ path: "out/style.css", size: 13 }] }]),
		];
		cerea.bodies[SHA1] = page;
		const screen = await mount();
		await arrive(presentedFrames());
		goOffline();
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		const frame = screen.getByTitle("File preview").element() as HTMLIFrameElement;
		// the page's file comes from Cerea's copy of the file, named in the manifest
		cerea.bodies["out/style.css"] = "h1{color:red}";
		await vi.waitFor(() => expect(frame.getAttribute("srcdoc") ?? "").toContain("Styled"));
		expect(cerea.served.some((u) => u.includes("?file=out%2Fstyle.css"))).toBe(true);
		// nothing was asked of the computer
		expect(fake.stats).toEqual([]);
		expect(fake.reads).toEqual([]);
		expect(cerea.posts).toEqual([]);
	});

	it("sends the files a page loaded with its copy", async () => {
		const page =
			'<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Styled</h1></body></html>';
		fake.files = {
			"out/report.html": { revision: "r1", text: page },
			"out/style.css": { revision: "c1", text: "h1{color:red}" },
		};
		stubCerea();
		cerea.answer = { copied: true, artifact: copyOf("out/report.html", [{ sha256: SHA1 }]) };
		cerea.bodies[SHA1] = page;
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await vi.waitFor(() => expect(cerea.posts).toHaveLength(1));
		expect(cerea.posts[0].sources).toEqual(["out/style.css"]);
	});

	it("says the copy was not kept, and still opens the file from the computer", async () => {
		stubCerea();
		cerea.answer = { copied: false, reason: "cap" };
		const screen = await mount();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect
			.element(screen.getByTestId("presented-not-kept"))
			.toMatchTextContent("No copy was kept, so this file opens from the computer.");
		await expect.element(screen.getByTestId("agent-presented-not-kept")).toBeVisible();
		const frame = screen.getByTitle("File preview").element() as HTMLIFrameElement;
		await vi.waitFor(() =>
			expect(frame.getAttribute("srcdoc") ?? "").toContain("Quarterly numbers")
		);
	});

	it("says a copy changed since it was shown", async () => {
		stubCerea();
		cerea.list = [
			copyOf("out/report.html", [
				{ sha256: SHA1, revision: "r2", shownRevision: "r1", changedSinceShown: true },
			]),
		];
		cerea.bodies[SHA1] = PAGE;
		const screen = await mount();
		await arrive(presentedFrames());
		goOffline();
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect.element(screen.getByTestId("presented-changed")).toBeVisible();
	});

	it("lists the versions as the agent on the computer's, and deletes the older ones", async () => {
		stubCerea();
		cerea.list = [
			copyOf("out/report.html", [
				{ sha256: SHA1, callId: "call_0", shownRevision: "r0", revision: "r0" },
				{ sha256: SHA2 },
			]),
		];
		cerea.bodies[SHA1] = PAGE.replace("Quarterly", "Old");
		cerea.bodies[SHA2] = PAGE;
		const screen = await mount();
		await arrive(presentedFrames());
		goOffline();
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect.element(screen.getByTestId("version-author")).toMatchTextContent("Agent on Box");
		await press(screen.getByTestId("delete-older-versions"));
		await press(screen.getByRole("button", { name: "Delete", exact: true }));
		await vi.waitFor(() =>
			expect(cerea.prunes).toEqual(["/api/v3/agents/artifacts/f1/older-versions"])
		);
		await expect.element(screen.getByTestId("delete-older-note")).toBeVisible();
		await expect
			.element(screen.getByTestId("delete-older-note"))
			.toMatchTextContent(/kept because they are shared/);
	});

	it("offers Share link only for a version Cerea holds a copy of (ADR 0150 item 3)", async () => {
		const signedIn = { user: { id: "u1" }, artifactSharingEnabled: true };
		// A copy: the panel's version is the copy, so the button is there.
		stubCerea();
		cerea.list = [copyOf("out/report.html", [{ sha256: SHA1 }])];
		cerea.bodies[SHA1] = PAGE;
		let screen = await mount(true, signedIn);
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect.element(screen.getByTestId("share-link-button")).toBeVisible();
		await unmountRendered();
		sidePane.close();

		// No copy (the file as it is on the computer): no button.
		stubCerea();
		cerea.list = [];
		cerea.answer = { copied: false, reason: "unavailable" };
		fake.files = { "out/report.html": { revision: "r1", text: PAGE } };
		screen = await mount(true, signedIn);
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect.element(screen.getByTitle("File preview")).toBeVisible();
		await expect.element(screen.getByTestId("share-link-button")).not.toBeInTheDocument();
	});

	it("offers no Share link while the administrator has sharing off", async () => {
		stubCerea();
		cerea.list = [copyOf("out/report.html", [{ sha256: SHA1 }])];
		cerea.bodies[SHA1] = PAGE;
		const screen = await mount(true, { user: { id: "u1" }, artifactSharingEnabled: false });
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect.element(screen.getByTitle("File preview")).toBeVisible();
		await expect.element(screen.getByTestId("share-link-button")).not.toBeInTheDocument();
	});

	it("opens a copied Word file in the chat's file view, from the copy", async () => {
		stubCerea();
		fake.files = { "out/memo.docx": { revision: "w1", size: 10 } };
		cerea.answer = {
			copied: true,
			artifact: copyOf("out/memo.docx", [{ sha256: SHA1, shownRevision: "w1", revision: "w1" }]),
		};
		cerea.bodies[SHA1] = "not really a docx";
		const screen = await mount();
		await arrive(
			presentedFrames({
				path: "out/memo.docx",
				kind: "file",
				title: "Memo",
				revision: "w1",
				size: 10,
			})
		);
		expect(cerea.posts).toEqual([]);
		await press(screen.getByRole("button", { name: "Open memo.docx" }));
		await vi.waitFor(() => expect(cerea.posts).toHaveLength(1));
		expect(cerea.posts[0]).toMatchObject({ path: "out/memo.docx" });
		await expect.element(screen.getByTestId("file-artifact-view")).toBeVisible();
		await vi.waitFor(() => expect(cerea.served.some((u) => u.startsWith(`f1/${SHA1}`))).toBe(true));
	});

	it("says Download is a copy kept for another show when this show has none", async () => {
		stubCerea();
		fake.files = { "out/memo.docx": { revision: "w1", size: 10 } };
		cerea.list = [
			copyOf("out/memo.docx", [
				{ sha256: SHA1, callId: "call_0", shownRevision: "w0", revision: "w0" },
			]),
		];
		const screen = await mount();
		await arrive(
			presentedFrames({
				path: "out/memo.docx",
				kind: "file",
				title: "Memo",
				revision: "w1",
				size: 10,
			})
		);
		await expect.element(screen.getByTestId("agent-presented-other-copy")).toBeVisible();
	});

	it("says nothing of the sort when the copy stands for this show (even shown again with the same bytes)", async () => {
		stubCerea();
		fake.files = { "out/memo.docx": { revision: "w1", size: 10 } };
		cerea.list = [
			copyOf("out/memo.docx", [{ sha256: SHA1, callId: "call_0", callIds: ["call_0", "call_1"] }]),
		];
		const screen = await mount();
		await arrive(
			presentedFrames({
				path: "out/memo.docx",
				kind: "file",
				title: "Memo",
				revision: "w1",
				size: 10,
			})
		);
		await expect.element(screen.getByRole("button", { name: "Open memo.docx" })).toBeVisible();
		expect(screen.getByTestId("agent-presented-other-copy").elements()).toHaveLength(0);
	});
});

describe("editing a copy and writing it back to the computer (ADR 0150 item 4)", () => {
	const TABLE = "name,qty\nbolts,4\n";
	const SHA_T = "3".repeat(64);
	const SHA_U = "4".repeat(64);
	const tableCopy = (extra: Parameters<typeof copyOf>[1] = []) =>
		copyOf("data/t.csv", [{ sha256: SHA_T, revision: "r1", shownRevision: "r1" }, ...extra]);

	/** A computer that may write files, unless the test takes that away. */
	function mountEditable(
		device: { fileWrite?: boolean; policy?: Record<string, unknown> } = {},
		pageData: Record<string, unknown> = {}
	) {
		codeDeviceList.devices = [
			{
				id: "d1",
				name: "Box",
				status: "paired",
				online: true,
				backends: [{ id: "opencode", capabilities: { showUser: true } }],
				machine: {
					capabilities: {
						files: true,
						fileDownload: true,
						fileWrite: device.fileWrite ?? true,
						fileTransfer: true,
					},
				},
				policy: device.policy ?? { fileWrite: "allowed" },
			},
		] as unknown as typeof codeDeviceList.devices;
		codeDeviceList.loading = false;
		return renderWithApp(
			AgentView,
			{ deviceId: "d1", agentId: "a1", workspaceId: "w1" },
			{ page: { data: { codeFilesEnabled: true, codeFileWriteEnabled: true, ...pageData } } }
		);
	}
	const open = async (screen: Awaited<ReturnType<typeof mountEditable>>, title = "Stock") => {
		// The composer takes the focus two frames after it mounts: before that, it would take it from
		// a cell being filled, and the text with it.
		await expect.element(screen.getByRole("combobox")).toHaveFocus();
		await arrive(
			presentedFrames({
				path: "data/t.csv",
				kind: "csv",
				title,
				revision: "r1",
				size: TABLE.length,
			})
		);
		await press(screen.getByRole("button", { name: `Open file: ${title}` }));
	};
	const arrange = () => {
		stubCerea();
		fake.files = { "data/t.csv": { revision: "r1", text: TABLE } };
		cerea.list = [tableCopy()];
		cerea.bodies[SHA_T] = TABLE;
	};

	it("offers Edit on a copied table where the computer may write files", async () => {
		arrange();
		const screen = await mountEditable();
		await open(screen);
		await expect.element(screen.getByTestId("table-edit")).toBeVisible();
	});

	it.each([
		["the deployment has file saving off", {}, { codeFileWriteEnabled: false }],
		["this galopin cannot save files", { fileWrite: false }, {}],
		["the computer's policy does not allow writing", { policy: { fileWrite: "denied" } }, {}],
		["the computer's files policy is off", { policy: { files: "off", fileWrite: "allowed" } }, {}],
	])("offers no Edit when %s", async (_why, device, pageData) => {
		arrange();
		const screen = await mountEditable(device, pageData);
		await arrive(
			presentedFrames({ path: "data/t.csv", kind: "csv", title: "Stock", revision: "r1", size: 17 })
		);
		const card = screen.getByRole("button", { name: "Open file: Stock" });
		if ((await card.query()) === null) return; // a files policy of off shows no card at all
		await press(card);
		await expect.element(screen.getByText("bolts")).toBeVisible();
		await expect.element(screen.getByTestId("table-edit")).not.toBeInTheDocument();
	});

	it("offers no Edit on the file as it is on the computer, which has no copy yet", async () => {
		stubCerea();
		fake.files = { "data/t.csv": { revision: "r1", text: TABLE } };
		cerea.list = [];
		cerea.answer = { copied: false, reason: "unavailable" };
		const screen = await mountEditable();
		await open(screen);
		await expect.element(screen.getByText("bolts")).toBeVisible();
		await expect.element(screen.getByTestId("table-edit")).not.toBeInTheDocument();
	});

	it("offers no Edit on a page, a source file or an Office file", async () => {
		stubCerea();
		cerea.list = [copyOf("out/report.html", [{ sha256: SHA1 }])];
		cerea.bodies[SHA1] = PAGE;
		const screen = await mountEditable();
		await arrive(presentedFrames());
		await press(screen.getByRole("button", { name: "Open file: Quarterly report" }));
		await expect.element(screen.getByTitle("File preview")).toBeVisible();
		await expect.element(screen.getByTestId("artifact-edit-button")).not.toBeInTheDocument();
		await expect.element(screen.getByTestId("table-edit")).not.toBeInTheDocument();
	});

	it("writes a table edit back with the version edited, and lists it as the user's version", async () => {
		arrange();
		const screen = await mountEditable();
		await open(screen);
		await press(screen.getByTestId("table-edit"));
		await screen.getByRole("textbox").nth(3).fill("9");
		cerea.editAnswer = {
			status: 200,
			body: {
				saved: true,
				artifact: tableCopy([
					{
						sha256: SHA_U,
						author: "user",
						callId: undefined,
						shownRevision: undefined,
						revision: "r2",
					},
				]),
			},
		};
		cerea.bodies[SHA_U] = "name,qty\nbolts,9\n";
		await press(screen.getByTestId("table-edit-done"));
		await vi.waitFor(() => expect(cerea.edits).toHaveLength(1));
		expect(cerea.edits[0]).toMatchObject({
			baseVersionId: `v${SHA_T}`,
			content: "name,qty\nbolts,9\n",
		});
		expect(cerea.edits[0].editSession).toBeTruthy();
		// the saved edit is a version of its own, marked as the user's, and is the one on show
		await expect.element(screen.getByTestId("version-author")).toBeVisible();
		await vi.waitFor(() =>
			expect(screen.getByTestId("version-author").element().textContent).toContain("Your edits")
		);
		await expect.element(screen.getByTestId("table-edit")).toBeVisible();
	});

	it("shows a conflict as one, keeps the edit open and shows the current file on request", async () => {
		arrange();
		const screen = await mountEditable();
		await open(screen);
		await press(screen.getByTestId("table-edit"));
		await screen.getByRole("textbox").nth(3).fill("9");
		cerea.editAnswer = { status: 409, body: { code: "file_changed", status: 409, detail: "no" } };
		// the agent has since rewritten the file
		fake.files = { "data/t.csv": { revision: "r7", text: "name,qty\nnuts,1\n" } };
		await press(screen.getByTestId("table-edit-done"));
		await expect.element(screen.getByTestId("agent-edit-failed")).toBeVisible();
		expect(screen.getByTestId("agent-edit-failed").element().getAttribute("data-reason")).toBe(
			"conflict"
		);
		await expect.element(screen.getByTestId("table-edit-done")).toBeVisible();
		// dropping the draft is asked first
		vi.spyOn(window, "confirm").mockReturnValue(true);
		await press(screen.getByTestId("agent-edit-reload"));
		await expect.element(screen.getByText("nuts")).toBeVisible();
		expect(cerea.edits).toHaveLength(1);
	});

	it("says the computer is offline when saving is refused for that, and queues nothing", async () => {
		arrange();
		const screen = await mountEditable();
		await open(screen);
		await press(screen.getByTestId("table-edit"));
		await screen.getByRole("textbox").nth(3).fill("9");
		cerea.editAnswer = {
			status: 503,
			body: { code: "computer_offline", status: 503, detail: "no" },
		};
		await press(screen.getByTestId("table-edit-done"));
		await expect.element(screen.getByTestId("agent-edit-failed")).toBeVisible();
		expect(screen.getByTestId("agent-edit-failed").element().textContent).toContain("offline");
		expect(cerea.edits).toHaveLength(1);
	});
});
