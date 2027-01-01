import { describe, it, expect, vi, beforeEach } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage } from "vitest/browser";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import AgentComposer from "./AgentComposer.svelte";
import { get } from "svelte/store";
import { error as errorToast } from "#lib/stores/errors.ts";
import { CLIPBOARD_MIME, LONG_PASTE_CHARS } from "#lib/utils/composerFiles.ts";

// The composer's MCP stores read `$env/dynamic/public` at module scope and
// fetch on import; no SvelteKit env or API exists in the browser project.
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listAgentCommands: async () => ({ commands: [] }),
}));

const calls: string[] = [];
const onsend = vi.fn(async (text: string, _files: File[]) => {
	calls.push(`send:${text}`);
});
const onstop = vi.fn<() => Promise<boolean>>(async () => {
	calls.push("stop");
	return true;
});

function settingsContext() {
	const store = writable({});
	return {
		context: new Map<unknown, unknown>([["settings", { subscribe: store.subscribe }]]),
	};
}

function mount(
	running: boolean,
	steer = true,
	options: { modelIsMultimodal?: boolean; modelsFailure?: string } = {}
) {
	return renderWithApp(
		AgentComposer,
		{
			deviceId: "d1",
			agentId: "a1",
			agent: null,
			running,
			steerSupported: steer,
			onsend,
			onstop,
			onchanged: () => {},
			...(options.modelIsMultimodal !== undefined
				? { modelIsMultimodal: options.modelIsMultimodal, mimeTypes: ["image/png", "text/plain"] }
				: {}),
			...(options.modelsFailure !== undefined ? { modelsFailure: options.modelsFailure } : {}),
		},
		settingsContext()
	);
}

beforeEach(() => {
	calls.length = 0;
	onsend.mockClear();
	onstop.mockClear();
	onstop.mockImplementation(async () => {
		calls.push("stop");
		return true;
	});
	// Composer drafts persist in localStorage across mounts by design; clear
	// them so every test starts from an empty box (all mounts here share the
	// same device+agent key).
	for (let i = localStorage.length - 1; i >= 0; i--) {
		const key = localStorage.key(i);
		if (key?.startsWith("cerea:composer-draft:")) localStorage.removeItem(key);
	}
});

for (const [label, width] of [
	["desktop", 1200],
	["mobile", 400],
] as const) {
	describe(`AgentComposer steering (${label})`, () => {
		it("keeps Send beside Stop while a turn runs, and a prompt steers it", async () => {
			await browserPage.viewport(width, 800);
			const screen = await mount(true);
			await expect.element(screen.getByRole("button", { name: "Stop generating" })).toBeVisible();
			const send = screen.getByRole("button", { name: "Send message" });
			await expect.element(send).toBeDisabled();

			await screen.getByPlaceholder("Follow up with the agent…").fill("also cover the edge case");
			await expect.element(send).toBeEnabled();
			await send.click();

			await vi.waitFor(() => expect(onsend).toHaveBeenCalledTimes(1));
			expect(onsend.mock.calls[0][0]).toBe("also cover the edge case");
			expect(onstop).not.toHaveBeenCalled();
		});

		it("offers no chevron, and no Stop, when idle", async () => {
			await browserPage.viewport(width, 800);
			const screen = await mount(false);
			await expect.element(screen.getByRole("button", { name: "Send message" })).toBeVisible();
			expect(screen.getByRole("button", { name: "Stop generating" }).elements()).toHaveLength(0);
			expect(screen.getByRole("button", { name: "More ways to send" }).elements()).toHaveLength(0);
		});

		it("keeps what was typed while a send was in flight", async () => {
			await browserPage.viewport(width, 800);
			let land: () => void = () => {};
			onsend.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						land = resolve;
					})
			);
			const screen = await mount(false);
			const box = screen.getByPlaceholder("Follow up with the agent…");
			await box.fill("first message");
			await screen.getByRole("button", { name: "Send message" }).click();
			await vi.waitFor(() => expect(onsend).toHaveBeenCalledTimes(1));

			// The next message, typed before the first has landed.
			await box.fill("second message");
			land();
			await vi.waitFor(() => expect(onsend).toHaveBeenCalledTimes(1));
			await expect.element(box).toHaveValue("second message");
			await new Promise((resolve) => setTimeout(resolve, 100));
			await expect.element(box).toHaveValue("second message");
		});

		it("still refuses a slash command while a turn runs, on Send and on Stop and send", async () => {
			await browserPage.viewport(width, 800);
			const screen = await mount(true);
			await screen.getByPlaceholder("Follow up with the agent…").fill("/new");
			await screen.getByRole("button", { name: "More ways to send" }).click();
			await screen.getByRole("menuitem", { name: "Stop and send" }).click();
			await vi.waitFor(() => expect(get(errorToast)).toMatch(/still working/));
			expect(onstop).not.toHaveBeenCalled();
			expect(onsend).not.toHaveBeenCalled();

			errorToast.set(undefined);
			await screen.getByRole("button", { name: "Send message" }).click();
			await vi.waitFor(() => expect(get(errorToast)).toMatch(/still working/));
			expect(onsend).not.toHaveBeenCalled();
		});

		it("shows Stop alone when the backend cannot fold a mid-turn prompt", async () => {
			await browserPage.viewport(width, 800);
			const screen = await mount(true, false);
			await expect.element(screen.getByRole("button", { name: "Stop generating" })).toBeVisible();
			expect(screen.getByRole("button", { name: "Send message" }).elements()).toHaveLength(0);
			expect(screen.getByRole("button", { name: "More ways to send" }).elements()).toHaveLength(0);
		});

		it("Stop and send stops first, then sends, in that order", async () => {
			await browserPage.viewport(width, 800);
			const screen = await mount(true);
			await screen.getByPlaceholder("Follow up with the agent…").fill("new direction");
			await screen.getByRole("button", { name: "More ways to send" }).click();
			await screen.getByRole("menuitem", { name: "Stop and send" }).click();

			await vi.waitFor(() => expect(calls).toEqual(["stop", "send:new direction"]));
		});

		it("Stop and send sends nothing, and keeps the draft, when the stop was refused", async () => {
			await browserPage.viewport(width, 800);
			onstop.mockImplementation(async () => {
				calls.push("stop");
				return false;
			});
			const screen = await mount(true);
			await screen.getByPlaceholder("Follow up with the agent…").fill("new direction");
			await screen.getByRole("button", { name: "More ways to send" }).click();
			await screen.getByRole("menuitem", { name: "Stop and send" }).click();

			await vi.waitFor(() => expect(calls).toEqual(["stop"]));
			await expect
				.element(screen.getByPlaceholder("Follow up with the agent…"))
				.toHaveValue("new direction");
			expect(onsend).not.toHaveBeenCalled();
		});
	});
}

describe("AgentComposer image attachments", () => {
	it("offers Add image(s) when the session's model takes images", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(true, true, { modelIsMultimodal: true });
		await screen.getByRole("button", { name: "Add attachment" }).click();
		await expect.element(screen.getByRole("menuitem", { name: "Add image(s)" })).toBeVisible();
		await expect.element(screen.getByRole("menuitem", { name: "Add file" })).toBeVisible();
	});

	it("hides Add image(s) for a model that says nothing about images", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(true, true, { modelIsMultimodal: false });
		await screen.getByRole("button", { name: "Add attachment" }).click();
		await expect.element(screen.getByRole("menuitem", { name: "Add file" })).toBeVisible();
		expect(screen.getByRole("menuitem", { name: "Add image(s)" }).elements()).toHaveLength(0);
	});

	it("keeps a pasted screenshot as a chip, and drops what the allowlist refuses", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(true, true, { modelIsMultimodal: true });

		const target = screen.getByPlaceholder("Follow up with the agent…").element() as HTMLElement;
		const dt = new DataTransfer();
		dt.items.add(new File(["png"], "shot.png", { type: "image/png" }));
		dt.items.add(new File(["pdf"], "paper.pdf", { type: "application/pdf" }));
		const event = new ClipboardEvent("paste", {
			bubbles: true,
			cancelable: true,
			clipboardData: dt,
		});
		target.dispatchEvent(event);

		// The image became a compact thumbnail (an image chip renders the name
		// as the img's alt), on its own line above the input — never in the
		// input's row, where even a small one squeezed the text. The pdf is
		// outside the allowlist and never shows.
		expect(event.defaultPrevented).toBe(true);
		await vi.waitFor(() =>
			expect(document.body.querySelector('[data-testid="composer-image-thumb"]')).not.toBeNull()
		);
		const thumb = document.body.querySelector('[data-testid="composer-image-thumb"] img');
		expect(thumb?.className).toContain("size-14");
		expect(document.body.querySelector('img[alt="paper.pdf"]')).toBeNull();
	});

	it("lets a long pasted text be sent as the query without extra text", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(false, true, { modelIsMultimodal: false });

		const send = screen.getByRole("button", { name: "Send message" });
		await expect.element(send).toBeDisabled();

		const longText = "a".repeat(LONG_PASTE_CHARS);
		const target = screen.getByPlaceholder("Follow up with the agent…").element() as HTMLElement;
		const dt = new DataTransfer();
		dt.setData("text/plain", longText);
		const event = new ClipboardEvent("paste", {
			bubbles: true,
			cancelable: true,
			clipboardData: dt,
		});
		target.dispatchEvent(event);

		expect(event.defaultPrevented).toBe(true);
		await expect.element(screen.getByText("Pasted Content")).toBeVisible();
		await expect.element(send).toBeEnabled();

		await send.click();
		await vi.waitFor(() => expect(onsend).toHaveBeenCalledTimes(1));
		expect(onsend.mock.calls[0][0]).toBe("");
		const sentFiles = onsend.mock.calls[0][1];
		expect(sentFiles).toHaveLength(1);
		expect(sentFiles[0]).toMatchObject({ name: "Pasted Content", type: CLIPBOARD_MIME });
		await expect.element(send).toBeDisabled();
		expect(screen.getByText("Pasted Content").elements()).toHaveLength(0);
	});

	it("allows Stop and send with only a long pasted text", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(true, true, { modelIsMultimodal: false });

		const target = screen.getByPlaceholder("Follow up with the agent…").element() as HTMLElement;
		const dt = new DataTransfer();
		dt.setData("text/plain", "b".repeat(LONG_PASTE_CHARS));
		target.dispatchEvent(
			new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt })
		);
		await expect.element(screen.getByText("Pasted Content")).toBeVisible();

		await screen.getByRole("button", { name: "More ways to send" }).click();
		await screen.getByRole("menuitem", { name: "Stop and send" }).click();

		await vi.waitFor(() => expect(calls).toEqual(["stop", "send:"]));
		const sentFiles = onsend.mock.calls[0][1];
		expect(sentFiles).toHaveLength(1);
		expect(sentFiles[0]).toMatchObject({ name: "Pasted Content", type: CLIPBOARD_MIME });
	});

	it("keeps a long paste as text when the session accepts no file attachments", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(false, true);

		const target = screen.getByPlaceholder("Follow up with the agent…").element() as HTMLElement;
		const dt = new DataTransfer();
		dt.setData("text/plain", "c".repeat(LONG_PASTE_CHARS));
		const event = new ClipboardEvent("paste", {
			bubbles: true,
			cancelable: true,
			clipboardData: dt,
		});
		target.dispatchEvent(event);

		expect(event.defaultPrevented).toBe(false);
		expect(screen.getByText("Pasted Content").elements()).toHaveLength(0);
	});
});

describe("AgentComposer file drag and drop", () => {
	it("swaps the input for the dropzone while files drag over, and a drop becomes a chip", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(true, true, { modelIsMultimodal: true });

		// The dragenter fires on the textarea and bubbles to the window
		// handler, exactly as a real drag does.
		const target = screen.getByPlaceholder("Follow up with the agent…").element() as HTMLElement;
		target.dispatchEvent(new DragEvent("dragenter", { bubbles: true }));

		await vi.waitFor(() => expect(document.body.querySelector("#dropzone")).not.toBeNull());
		// While the drag is on, the input gave its row to the dropzone.
		expect(screen.getByPlaceholder("Follow up with the agent…").elements()).toHaveLength(0);

		const zone = document.body.querySelector("#dropzone");
		const dt = new DataTransfer();
		dt.items.add(new File(["png"], "shot.png", { type: "image/png" }));
		zone?.dispatchEvent(
			new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })
		);

		// The dropped file took the same path as a picked or pasted one —
		// the same chips — and the drop ended the drag: the input is back.
		await vi.waitFor(() =>
			expect(document.body.querySelector('[data-testid="composer-image-thumb"]')).not.toBeNull()
		);
		await vi.waitFor(() =>
			expect(screen.getByPlaceholder("Follow up with the agent…").elements()).toHaveLength(1)
		);
		expect(document.body.querySelector("#dropzone")).toBeNull();
	});

	it("offers no dropzone when the session accepts no files", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(true);
		const target = screen.getByPlaceholder("Follow up with the agent…").element() as HTMLElement;
		target.dispatchEvent(new DragEvent("dragenter", { bubbles: true }));
		expect(document.body.querySelector("#dropzone")).toBeNull();
		expect(screen.getByPlaceholder("Follow up with the agent…").elements()).toHaveLength(1);
	});
});

describe("AgentComposer models failure reason", () => {
	it("shows the reason when the failure text is clicked", async () => {
		await browserPage.viewport(1200, 800);
		const reason = "Mistral Vibe returned 401: invalid API key";
		const screen = await mount(false, true, { modelsFailure: reason });
		const failure = screen.getByRole("button", { name: "Could not load models" });
		await expect.element(failure).toBeVisible();
		expect(screen.getByRole("note").elements()).toHaveLength(0);

		await failure.click();
		await expect.element(screen.getByRole("note")).toMatchTextContent(reason);
	});

	it("caps a long reason at 300 characters", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount(false, true, { modelsFailure: "x".repeat(500) });
		await screen.getByRole("button", { name: "Could not load models" }).click();
		await expect.element(screen.getByRole("note")).toBeVisible();
		const shown = document.querySelector('[role="note"] p')?.textContent ?? "";
		expect(shown.length).toBeLessThanOrEqual(300);
		expect(shown.endsWith("…")).toBe(true);
	});
});
