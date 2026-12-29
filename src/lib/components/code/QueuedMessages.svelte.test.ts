import { describe, expect, it, vi } from "vitest";
import { page as browserPage } from "vitest/browser";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import QueuedMessages from "./QueuedMessages.svelte";

describe("QueuedMessages", () => {
	it("shows nothing when no message is waiting", async () => {
		const { container } = await renderWithApp(QueuedMessages, { queued: [], oncancel: vi.fn() });
		expect(container.querySelector('[data-testid="queued-messages"]')).toBeNull();
	});

	it("lists the waiting messages, oldest first, each cancellable by its id", async () => {
		const oncancel = vi.fn();
		await renderWithApp(QueuedMessages, {
			queued: [
				{ id: "c2", text: "then run the tests" },
				{ id: "c3", text: "and the linter" },
			],
			oncancel,
		});
		await expect.element(browserPage.getByText("then run the tests")).toBeInTheDocument();
		await expect.element(browserPage.getByText("and the linter")).toBeInTheDocument();
		await browserPage.getByRole("button", { name: "Cancel this message" }).nth(1).click();
		expect(oncancel).toHaveBeenCalledWith("c3");
	});
});

describe("QueuedMessages in a chat", () => {
	it("offers edit where it can be taken back, and neither button while it is on its way", async () => {
		const onedit = vi.fn();
		const oncancel = vi.fn();
		await renderWithApp(QueuedMessages, {
			queued: [
				{ id: "c1", text: "", files: 2 },
				{ id: "c2", text: "on its way", busy: true },
			],
			oncancel,
			onedit,
			editLabel: "Edit this message",
			filesLabel: (count: number) => `Attached files: ${count}`,
		});
		await expect.element(browserPage.getByText("Attached files: 2")).toBeInTheDocument();
		const edits = browserPage.getByRole("button", { name: "Edit this message" });
		await edits.first().click();
		expect(onedit).toHaveBeenCalledWith("c1");
		await expect.element(edits.nth(1)).toBeDisabled();
		await expect
			.element(browserPage.getByRole("button", { name: "Cancel this message" }).nth(1))
			.toBeDisabled();
	});

	it("has no edit where the caller takes none", async () => {
		await renderWithApp(QueuedMessages, {
			queued: [{ id: "c1", text: "a follow-up" }],
			oncancel: vi.fn(),
		});
		expect(document.querySelectorAll("button")).toHaveLength(1);
	});

	it("offers Send now when onsendnow is provided and disables it while busy", async () => {
		const onsendnow = vi.fn();
		await renderWithApp(QueuedMessages, {
			queued: [
				{ id: "c1", text: "first queued" },
				{ id: "c2", text: "sending right now", busy: true },
			],
			oncancel: vi.fn(),
			onsendnow,
		});
		const buttons = browserPage.getByRole("button", { name: "Send now" });
		await buttons.first().click();
		expect(onsendnow).toHaveBeenCalledWith("c1");
		await expect.element(buttons.nth(1)).toBeDisabled();
	});
});
