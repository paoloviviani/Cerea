/** The note above an answer whose earlier messages were summarised: its three states. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

import CompactionNote from "./CompactionNote.svelte";
import ChatMessage from "./ChatMessage.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { MessageUpdateType, type MessageCompactionUpdate } from "#lib/types/MessageUpdate.ts";

const update = (status: MessageCompactionUpdate["status"], summary?: string) =>
	({
		type: MessageUpdateType.Compaction,
		status,
		...(summary ? { summary } : {}),
	}) satisfies MessageCompactionUpdate;

const shown = (text: string) => page.getByText(text, { exact: false }).elements().length > 0;

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("CompactionNote", () => {
	it("shows progress only while the message is being generated", async () => {
		await renderWithApp(CompactionNote, { update: update("running"), loading: true });
		await vi.waitFor(() => expect(shown("Summarizing earlier messages")).toBe(true));
		document.body.innerHTML = "";
		await renderWithApp(CompactionNote, { update: update("running"), loading: false });
		expect(shown("Summarizing earlier messages")).toBe(false);
	});

	it("says so when done, and shows the summary on request", async () => {
		await renderWithApp(CompactionNote, { update: update("done", "The **notes** text") });
		await vi.waitFor(() =>
			expect(shown("Earlier messages were summarized for the assistant")).toBe(true)
		);
		expect(shown("notes")).toBe(false);
		await page.getByRole("button", { name: "Show summary" }).click();
		await vi.waitFor(() => expect(shown("notes")).toBe(true));
		await expect.element(page.getByRole("button", { name: "Hide summary" })).toBeVisible();
	});

	it("shows nothing when it failed", async () => {
		await renderWithApp(CompactionNote, { update: update("failed"), loading: true });
		expect(document.body.textContent?.trim()).toBe("");
	});

	it("sits above the answer in the chat without splitting its text", async () => {
		vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
		await renderWithApp(ChatMessage, {
			message: {
				id: "a",
				from: "assistant",
				content: "The whole answer.",
				updates: [
					update("done", "notes"),
					{ type: MessageUpdateType.Stream, token: "The whole answer." },
				],
			},
		});
		await vi.waitFor(() => expect(shown("The whole answer.")).toBe(true));
		expect(shown("Earlier messages were summarized")).toBe(true);
	});
});
