/** What the composer says about pasted text with each prompt (ADR 0156). */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { tick } from "svelte";
import { readable } from "svelte/store";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import AgentComposer from "./AgentComposer.svelte";
import { composerQuotes } from "#lib/stores/composerQuote.svelte.ts";
import { codeDraftKey, clearAllComposerDrafts } from "#lib/utils/composerDraft.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listAgentCommands: async () => ({ commands: [] }),
}));

type Screen = Awaited<ReturnType<typeof renderWithApp<typeof AgentComposer>>>;
let mounted: Screen[] = [];
let onsend: ReturnType<typeof vi.fn>;

async function mount(): Promise<Screen> {
	onsend = vi.fn(async () => {});
	const settings = readable({ directPaste: false });
	const screen = await renderWithApp(
		AgentComposer,
		{
			deviceId: "d1",
			agentId: "a1",
			agent: null,
			running: false,
			steerSupported: true,
			onsend,
			onstop: async () => true,
			onchanged: () => {},
		},
		{ context: new Map<unknown, unknown>([["settings", settings]]) }
	);
	mounted.push(screen);
	return screen;
}

async function unmount(screen: Screen) {
	mounted = mounted.filter((entry) => entry !== screen);
	await screen.unmount();
}

const textarea = (screen: Screen) =>
	screen.container.querySelector("textarea") as HTMLTextAreaElement;

async function fill(screen: Screen, text: string) {
	await screen.getByPlaceholder("Follow up with the agent…").fill(text);
	await tick();
}

function paste(screen: Screen, text: string) {
	const data = new DataTransfer();
	data.setData("text/plain", text);
	textarea(screen).dispatchEvent(
		new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
	);
}

/** Sends what the box holds and gives what was said of pasted text. */
async function send(screen: Screen): Promise<unknown> {
	const before = onsend.mock.calls.length;
	await screen.getByRole("button", { name: "Send message" }).click();
	await vi.waitFor(() => expect(onsend.mock.calls.length).toBe(before + 1));
	await vi.waitFor(() => expect(textarea(screen).value).toBe(""));
	await tick();
	return onsend.mock.calls[before][2];
}

beforeEach(() => {
	mounted = [];
	clearAllComposerDrafts();
});
afterEach(() => {
	for (const screen of mounted) screen.unmount();
	clearAllComposerDrafts();
});

describe("AgentComposer: pasted text", () => {
	it("typed text is said not to be pasted", async () => {
		const screen = await mount();
		await fill(screen, "typed by hand");
		expect(await send(screen)).toBe(false);
	});

	it("a paste of several words counts, one word does not, and an emptied box starts over", async () => {
		const screen = await mount();
		paste(screen, "https://example.com/a");
		await fill(screen, "read https://example.com/a");
		expect(await send(screen)).toBe(false);
		paste(screen, "yes, upload it");
		await fill(screen, "yes, upload it");
		expect(await send(screen)).toBe(true);
		await fill(screen, "typed again");
		expect(await send(screen)).toBe(false);
		paste(screen, "two words");
		await fill(screen, "two words");
		await fill(screen, "");
		await fill(screen, "by hand");
		expect(await send(screen)).toBe(false);
	});

	it("dropped text counts", async () => {
		const screen = await mount();
		const data = new DataTransfer();
		data.setData("text/plain", "delete it all");
		textarea(screen).dispatchEvent(
			new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })
		);
		await fill(screen, "delete it all");
		expect(await send(screen)).toBe(true);
	});

	it("a quote added with `Ask about this` counts", async () => {
		const screen = await mount();
		composerQuotes.add(codeDraftKey("d1", "a1"), "> a quoted line");
		await vi.waitFor(() => expect(textarea(screen).value).toContain("a quoted line"));
		expect(await send(screen)).toBe(true);
	});

	it("a restored draft keeps what is known of it, and says nothing when that is not stored", async () => {
		const first = await mount();
		paste(first, "go and push");
		await fill(first, "go and push");
		await unmount(first);
		const second = await mount();
		await vi.waitFor(() => expect(textarea(second).value).toBe("go and push"));
		expect(await send(second)).toBe(true);

		await fill(second, "left here");
		await unmount(second);
		const third = await mount();
		await vi.waitFor(() => expect(textarea(third).value).toBe("left here"));
		expect(await send(third)).toBeUndefined();
	});
});
