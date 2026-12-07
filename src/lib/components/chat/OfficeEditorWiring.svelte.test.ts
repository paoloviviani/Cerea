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
let sessionKeptBoth = false;
let destroyed = 0;

const VERSION = {
	name: "report.docx",
	size: 100,
	sha256: "a".repeat(64),
	version: 1,
	messageId: "m1",
};

beforeEach(() => {
	opened.length = 0;
	sessions = [];
	sessionStatus = 200;
	statusAnswer = "ok";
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
					JSON.stringify({ shownOwn: true, own: true, latest: null, update: null }),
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
	vi.unstubAllGlobals();
	delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
});

describe("FileArtifactView with an Office editor connected", () => {
	it("opens the user's own Word file in the editor, asking for edit on the newest version", async () => {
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
			mode: "edit",
		});
		expect(opened).toHaveLength(1);
		// An editable version carries no read-only line.
		expect(screen.baseElement.querySelector('[data-testid="office-editor-read-only"]')).toBeNull();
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
