import FileArtifactView from "./FileArtifactView.svelte";
import { render } from "vitest-browser-svelte";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tick } from "svelte";
import { minimalPdf } from "$lib/utils/minimalPdf";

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
let assistantEditing = false;
let sessionKeptBoth = false;
let destroyed = 0;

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
	assistantEditing = false;
	sessionKeptBoth = false;
	destroyed = 0;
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
			if (url.endsWith("/euro-office")) {
				sessions.push({ url, body: JSON.parse(String(init?.body)) });
				return sessionStatus === 200
					? new Response(
							JSON.stringify({
								apiUrl: "http://office.test/api.js",
								config: { document: { key: "k" }, editorConfig: { mode: "edit" }, type: "desktop" },
								mode: "edit",
								keptBoth: sessionKeptBoth,
							})
						)
					: new Response("{}", { status: sessionStatus });
			}
			if (url.includes("/euro-office/status")) {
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
						update: null,
						assistantEditing,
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
		const screen = render(FileArtifactView, {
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
			sha256: VERSION.sha256,
			messageId: "m1",
			mode: "view",
			mobile: false,
			layout: "compact",
		});
		// An editable version carries no read-only line, and offers Edit.
		expect(screen.baseElement.querySelector('[data-testid="office-editor-read-only"]')).toBeNull();
		await screen.getByTestId("office-editor-edit").click();
		await expect.poll(() => sessions.length).toBe(2);
		expect(sessions[1].body).toMatchObject({
			sha256: VERSION.sha256,
			mode: "edit",
			layout: "compact",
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

	it("remembers the choice of the compact or the full editor, and of opening for editing", async () => {
		const first = render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await first.getByTestId("office-editor-edit").click();
		await first.getByTestId("office-editor-layout-full").click();
		await expect.poll(() => sessions.length).toBe(3);
		expect(sessions[2].body).toMatchObject({ mode: "edit", layout: "full" });
		first.unmount();
		// The next pane starts with the full editor, still reading first...
		sessions = [];
		const second = render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect.poll(() => sessions.length).toBe(1);
		expect(sessions[0].body).toMatchObject({ mode: "view", layout: "full" });
		// ...until the user says to open for editing straight away.
		await second.getByTestId("office-editor-reading-first").click();
		second.unmount();
		sessions = [];
		render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect.poll(() => sessions.length).toBe(1);
		expect(sessions[0].body).toMatchObject({ mode: "edit", layout: "full" });
	});

	it("keeps the phone editor as it is: no bar, its own reading view, asked to edit", async () => {
		setPhone(true);
		const screen = render(FileArtifactView, {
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
		const screen = render(FileArtifactView, {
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
		const screen = render(FileArtifactView, {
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
		render(FileArtifactView, {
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
		const screen = render(FileArtifactView, {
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
		const screen = render(FileArtifactView, {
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
		const screen = render(FileArtifactView, {
			version: VERSION,
			conversationId: "c1",
			editable: true,
			ownFile: true,
		});
		await expect.element(screen.getByTestId("office-editor-kept-both")).toBeVisible();
	});

	for (const phone of [false, true]) {
		it(`says the assistant is editing while it writes into the open document, on a ${phone ? "phone" : "desktop"}`, async () => {
			setPhone(phone);
			const screen = render(FileArtifactView, {
				version: VERSION,
				conversationId: "c1",
				editable: true,
				ownFile: true,
			});
			await expect
				.element(screen.getByTestId("office-editor"))
				.toHaveAttribute("data-phase", "ready");
			expect(
				screen.baseElement.querySelector('[data-testid="office-editor-assistant-editing"]')
			).toBeNull();
			assistantEditing = true;
			await expect
				.element(screen.getByTestId("office-editor-assistant-editing"), { timeout: 10_000 })
				.toHaveTextContent("Cerea assistant is editing");
			// The editor itself is left alone: no reload, no close.
			expect(destroyed).toBe(0);
			assistantEditing = false;
			await expect
				.poll(
					() => screen.baseElement.querySelector('[data-testid="office-editor-assistant-editing"]'),
					{ timeout: 10_000 }
				)
				.toBeNull();
		}, 30_000);
	}

	it("closes the editor when the pane goes away", async () => {
		const screen = render(FileArtifactView, {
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
