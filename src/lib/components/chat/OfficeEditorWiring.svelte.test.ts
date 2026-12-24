import FileArtifactView from "./FileArtifactView.svelte";
import { render } from "vitest-browser-svelte";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tick } from "svelte";
import { minimalPdf } from "#lib/utils/minimalPdf.ts";
import { runFiles } from "#lib/stores/runFiles.svelte.ts";

const state = vi.hoisted(() => ({
	data: { euroOfficeEnabled: true } as Record<string, unknown>,
}));
vi.mock("$app/state", () => ({
	page: {
		get data() {
			return state.data;
		},
		url: new URL("http://localhost/conversation/c1"),
		params: { id: "c1" },
	},
}));

interface Opened {
	id: string;
	config: Record<string, unknown>;
}
const opened: Opened[] = [];
let sessions: Array<{ url: string; body: Record<string, unknown> }> = [];
let sessionStatus = 200;
let statusAnswer: "ok" | "signed-out" = "ok";
let sessionKeptBoth = false;
let assistantWorking = false;
let destroyed = 0;
let savedByEditor: unknown[] = [];
const statusAsked: string[] = [];

const VERSION = {
	name: "report.docx",
	size: 100,
	sha256: "a".repeat(64),
	version: 1,
	messageId: "m1",
};

/** The pane is a phone's (narrow) or a desktop's. */
function setPhone(phone: boolean) {
	vi.spyOn(window, "matchMedia").mockImplementation(
		(query: string) =>
			({
				matches: phone && /max-width: 767px/.test(query),
				media: query,
				addEventListener() {},
				removeEventListener() {},
				addListener() {},
				removeListener() {},
				onchange: null,
				dispatchEvent: () => false,
			}) as unknown as MediaQueryList
	);
}

beforeEach(() => {
	localStorage.clear();
	setPhone(false);
	opened.length = 0;
	sessions = [];
	sessionStatus = 200;
	statusAnswer = "ok";
	sessionKeptBoth = false;
	assistantWorking = false;
	destroyed = 0;
	savedByEditor = [];
	statusAsked.length = 0;
	state.data = { euroOfficeEnabled: true };
	// The editor script is the server's: a stand-in `DocsAPI` that reports ready.
	(window as unknown as { DocsAPI: unknown }).DocsAPI = {
		DocEditor: class {
			constructor(id: string, config: Record<string, unknown>) {
				opened.push({ id, config });
				const events = config.events as { onDocumentReady: () => void };
				queueMicrotask(() => events.onDocumentReady());
			}
			destroyEditor() {
				destroyed += 1;
			}
		},
	};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/office-editor")) {
				sessions.push({ url, body: JSON.parse(String(init?.body)) });
				return sessionStatus === 200
					? new Response(
							JSON.stringify({
								apiUrl: "http://office.test/api.js",
								config: { document: { key: "k" }, editorConfig: { mode: "edit" }, type: "desktop" },
								mode: assistantWorking ? "view" : "edit",
								sessionContentKey: JSON.parse(String(init?.body)).contentKey,
								assistantWorking,
								keptBoth: sessionKeptBoth,
							})
						)
					: new Response("{}", { status: sessionStatus });
			}
			if (url.includes("/office-editor/status")) {
				statusAsked.push(url);
				if (statusAnswer === "signed-out") {
					// What a sign-in that has ended looks like to a fetch: a redirect to the sign-in page.
					const redirected = new Response("<html>sign in</html>", {
						headers: { "Content-Type": "text/html" },
					});
					Object.defineProperty(redirected, "redirected", { value: true });
					return redirected;
				}
				return new Response(
					JSON.stringify({
						shownOwn: true,
						own: true,
						latest: null,
						updates: savedByEditor,
						sideKept: [],
						assistantWorking,
					}),
					{ headers: { "Content-Type": "application/json" } }
				);
			}
			// The preview's own requests.
			return new Response(minimalPdf(1) as unknown as BodyInit, {
				headers: { "Content-Type": "application/pdf" },
			});
		})
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
});

describe("FileArtifactView with an Office editor connected", () => {
	it("opens the user's own Word file for reading first, and edits after the Edit button", async () => {
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-phase", "ready");
		expect(sessions).toHaveLength(1);
		expect(sessions[0].body).toMatchObject({
			name: "report.docx",
			contentKey: VERSION.sha256,
			messageId: "m1",
			mode: "view",
			mobile: false,
		});
		// An editable version carries no read-only line, and offers Edit.
		expect(screen.baseElement.querySelector('[data-testid="office-editor-read-only"]')).toBeNull();
		await screen.getByTestId("office-editor-edit").click();
		await expect.poll(() => sessions.length).toBe(2);
		expect(sessions[1].body).toMatchObject({
			contentKey: VERSION.sha256,
			mode: "edit",
		});
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-editing", "true");
		// Back to reading: the same version, asked to view; nothing is stored by switching.
		await screen.getByTestId("office-editor-read").click();
		await expect.poll(() => sessions.length).toBe(3);
		expect(sessions[2].body.mode).toBe("view");
		expect(opened).toHaveLength(3);
	});

	it("asks the public API what the editor saved, and lists the versions on their answers", async () => {
		const add = vi.spyOn(runFiles, "add");
		savedByEditor = [
			{
				messageId: "m2",
				runKey: "editor:1",
				files: [{ name: "report.docx", size: 4, contentKey: "b".repeat(64) }],
			},
		];
		await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect.poll(() => add.mock.calls.length, { timeout: 8000 }).toBeGreaterThan(0);
		expect(statusAsked[0]).toContain(
			`/api/v3/conversations/c1/office-editor/status?name=report.docx&sessionContentKey=${VERSION.sha256}&shownContentKey=${VERSION.sha256}`
		);
		expect(add).toHaveBeenCalledWith(
			"m2",
			expect.objectContaining({
				runKey: "editor:1",
				files: [{ name: "report.docx", size: 4, sha256: "b".repeat(64) }],
			})
		);
	});

	it("offers Full and Text view only, no reading-first checkbox, in reading and in editing", async () => {
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-phase", "ready");
		const options = () =>
			[...screen.baseElement.querySelectorAll('[data-testid^="office-editor-layout-"]')].map((el) =>
				el.getAttribute("data-testid")
			);
		expect(options()).toEqual(["office-editor-layout-full", "office-editor-layout-text"]);
		expect(
			screen.baseElement.querySelector('[data-testid="office-editor-reading-first"]')
		).toBeNull();
		await screen.getByTestId("office-editor-edit").click();
		await expect.poll(() => sessions.length).toBe(2);
		expect(options()).toEqual(["office-editor-layout-full", "office-editor-layout-text"]);
	});

	it("remembers the text view, and an older stored choice opens the full editor for reading", async () => {
		const first = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await first.getByTestId("office-editor-layout-text").click();
		await expect.poll(() => sessions.length).toBe(2);
		expect(sessions[1].body).toMatchObject({ mobile: true });
		first.unmount();
		sessions = [];
		const second = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect.poll(() => sessions.length).toBe(1);
		expect(sessions[0].body).toMatchObject({ mobile: true });
		second.unmount();
		// A value stored by an older version (compact, opening for editing) is read as Full, for reading.
		for (const key of Object.keys(localStorage)) {
			if (key.startsWith("cerea.officeEditor.")) {
				localStorage.setItem(key, JSON.stringify({ readingFirst: false, layout: "compact" }));
			}
		}
		sessions = [];
		await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect.poll(() => sessions.length).toBe(1);
		expect(sessions[0].body).toMatchObject({ mode: "view", mobile: false });
	});

	it("reopens in the view that is already chosen when it is clicked again (the way back)", async () => {
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await screen.getByTestId("office-editor-layout-text").click();
		await expect.poll(() => sessions.length).toBe(2);
		expect(sessions[1].body).toMatchObject({ mobile: true });
		// The editor put itself in another view: clicking Text view again reopens the text view.
		await screen.getByTestId("office-editor-layout-text").click();
		await expect.poll(() => sessions.length).toBe(3);
		expect(sessions[2].body).toMatchObject({ mobile: true });
		// Switching to Full and back to Text view always works.
		await screen.getByTestId("office-editor-layout-full").click();
		await expect.poll(() => sessions.length).toBe(4);
		expect(sessions[3].body).toMatchObject({ mobile: false });
		await screen.getByTestId("office-editor-layout-full").click();
		await expect.poll(() => sessions.length).toBe(5);
		expect(sessions[4].body).toMatchObject({ mobile: false });
		await screen.getByTestId("office-editor-layout-text").click();
		await expect.poll(() => sessions.length).toBe(6);
		expect(sessions[5].body).toMatchObject({ mobile: true });
	});

	it("the text view's own desktop-mode button switches to Full instead of reloading the page", async () => {
		localStorage.setItem("asc-force-editor-type", "desktop");
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		// A stale flag from an earlier press is cleared.
		expect(localStorage.getItem("asc-force-editor-type")).toBeNull();
		await screen.getByTestId("office-editor-layout-text").click();
		await expect.poll(() => sessions.length).toBe(2);
		const events = opened[1].config.events as {
			onSwitchEditorType?: (e: { data: { type: string; restart: boolean } }) => void;
		};
		expect(events.onSwitchEditorType).toBeTypeOf("function");
		events.onSwitchEditorType?.({ data: { type: "desktop", restart: true } });
		await expect.poll(() => sessions.length).toBe(3);
		expect(sessions[2].body).toMatchObject({ mobile: false });
		await expect
			.element(screen.getByTestId("office-editor-layout-full"))
			.toHaveAttribute("aria-pressed", "true");
		// And the way back is one click.
		await screen.getByTestId("office-editor-layout-text").click();
		await expect.poll(() => sessions.length).toBe(4);
		expect(sessions[3].body).toMatchObject({ mobile: true });
	});

	it("keeps the phone editor as it is: no bar, its own reading view, asked to edit", async () => {
		setPhone(true);
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-phase", "ready");
		expect(sessions[0].body).toMatchObject({ mode: "edit", mobile: true });
		expect(screen.baseElement.querySelector('[data-testid="office-editor-bar"]')).toBeNull();
	});

	it("asks to view, and says so, for an older version", async () => {
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: false,
			ownFile: true,
		});
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-phase", "ready");
		expect(sessions[0].body.mode).toBe("view");
		await expect.element(screen.getByTestId("office-editor-read-only")).toBeVisible();
		// Nothing to switch to: an older version is only read.
		expect(screen.baseElement.querySelector('[data-testid="office-editor-bar"]')).toBeNull();
	});

	it("leaves a file that is not the user's own (a shared link, a read-only view) as a preview", async () => {
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: false,
			ownFile: false,
		});
		await tick();
		expect(sessions).toHaveLength(0);
		expect(screen.baseElement.querySelector('[data-testid="office-editor"]')).toBeNull();
	});

	it("changes nothing when no editor is connected", async () => {
		state.data = { euroOfficeEnabled: false };
		await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await tick();
		expect(sessions).toHaveLength(0);
		expect(opened).toHaveLength(0);
	});

	it("falls back to the preview, with a line saying so, when the server cannot open it", async () => {
		sessionStatus = 503;
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect.element(screen.getByTestId("office-editor-unavailable")).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="office-editor"]')).toBeNull();
		expect(opened).toHaveLength(0);
	});

	it("says so when the sign-in ends while the editor is open, and leaves the editor alone", async () => {
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-phase", "ready");
		statusAnswer = "signed-out";
		await expect
			.element(screen.getByTestId("office-editor-signed-out"), { timeout: 10_000 })
			.toBeVisible();
		expect(destroyed).toBe(0);
		expect(opened).toHaveLength(1);
	});

	it("says that the assistant's edit is kept when the version is the user's save made alongside it", async () => {
		sessionKeptBoth = true;
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect.element(screen.getByTestId("office-editor-kept-both")).toBeVisible();
	});

	it("closes the editor when the pane goes away", async () => {
		const screen = await render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-phase", "ready");
		screen.unmount();
		expect(destroyed).toBeGreaterThanOrEqual(1);
	});
});

describe("the user and the assistant take turns on the file (ADR 0135)", () => {
	const mount = () =>
		render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});

	it("a user who is editing goes to reading with a note when the assistant takes the file, and edits again when it is done", async () => {
		const screen = await mount();
		await screen.getByTestId("office-editor-edit").click();
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-editing", "true");
		const before = sessions.length;
		const closed = destroyed;

		// The turn takes the file: the page sees it on its next status check.
		assistantWorking = true;
		await expect
			.element(screen.getByTestId("office-editor-assistant-working"), { timeout: 8000 })
			.toBeVisible();
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-editing", "false");
		// The editor was closed and reopened in reading, and the Edit button waits.
		// (it is left a moment to send what was typed first)
		await vi.waitFor(() => expect(destroyed).toBeGreaterThan(closed), { timeout: 8000 });
		expect(sessions.at(-1)?.body).toMatchObject({ mode: "view" });
		expect(sessions.length).toBeGreaterThan(before);
		await expect.element(screen.getByTestId("office-editor-edit")).toBeDisabled();

		// The turn ends: the editor reopens for editing, the note goes.
		assistantWorking = false;
		await expect
			.element(screen.getByTestId("office-editor"), { timeout: 8000 })
			.toHaveAttribute("data-editing", "true");
		expect(sessions.at(-1)?.body).toMatchObject({ mode: "edit" });
		await expect
			.element(screen.getByTestId("office-editor-assistant-working"))
			.not.toBeInTheDocument();
	});

	it("a pane that was only reading says so but is not reloaded, and stays reading after", async () => {
		const screen = await mount();
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-phase", "ready");
		const count = sessions.length;
		assistantWorking = true;
		await expect
			.element(screen.getByTestId("office-editor-assistant-working"), { timeout: 8000 })
			.toBeVisible();
		assistantWorking = false;
		await expect
			.element(screen.getByTestId("office-editor-assistant-working"), { timeout: 8000 })
			.not.toBeInTheDocument();
		expect(sessions).toHaveLength(count);
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-editing", "false");
	});

	it("a pane opened while the assistant has the file shows the note and no way to edit yet", async () => {
		assistantWorking = true;
		const screen = await mount();
		await expect.element(screen.getByTestId("office-editor-assistant-working")).toBeVisible();
		await expect.element(screen.getByTestId("office-editor-edit")).toBeDisabled();
	});

	it("a phone's editor goes to reading and back, by itself", async () => {
		setPhone(true);
		const screen = await mount();
		await expect
			.element(screen.getByTestId("office-editor"))
			.toHaveAttribute("data-phase", "ready");
		const count = sessions.length;
		assistantWorking = true;
		await expect
			.element(screen.getByTestId("office-editor-assistant-working"), { timeout: 8000 })
			.toBeVisible();
		await vi.waitFor(() => expect(sessions.length).toBeGreaterThan(count), { timeout: 8000 });
		assistantWorking = false;
		await expect
			.element(screen.getByTestId("office-editor-assistant-working"), { timeout: 8000 })
			.not.toBeInTheDocument();
		expect(sessions.at(-1)?.body).toMatchObject({ mobile: true });
	});
});
