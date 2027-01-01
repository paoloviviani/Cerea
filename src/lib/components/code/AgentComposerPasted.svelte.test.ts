/** What the composer says about pasted text with each prompt (ADR 0156). */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { tick } from "svelte";
import { readable } from "svelte/store";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import AgentComposer from "./AgentComposer.svelte";
import { openElsewhere } from "#lib/stores/openElsewhere.svelte.ts";
import { composerQuotes } from "#lib/stores/composerQuote.svelte.ts";
import {
	codeDraftKey,
	clearAllComposerDrafts,
	clearComposerDraft,
	readComposerDraft,
	readDraftPasted,
} from "#lib/utils/composerDraft.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listAgentCommands: async () => {
		commands.listed += 1;
		return { commands: commands.list };
	},
	runAgentCommand: async (_device: string, _agent: string, body: Record<string, unknown>) => {
		commands.run.push(body);
		if (commands.elsewhere) {
			const { CodeApiError } = await import("#lib/code/client.ts");
			throw new CodeApiError("open elsewhere", 409, "open_elsewhere", { force: true });
		}
		return { ok: true };
	},
}));

const commands = vi.hoisted(() => ({
	list: [] as Array<{ name: string; description: string; origin: string; hints: string[] }>,
	listed: 0,
	run: [] as Array<Record<string, unknown>>,
	elsewhere: false,
}));

type Screen = Awaited<ReturnType<typeof renderWithApp<typeof AgentComposer>>>;
let mounted: Screen[] = [];
let onsend: ReturnType<typeof vi.fn>;

async function mount(running = false): Promise<Screen> {
	onsend = vi.fn(async () => {});
	const settings = readable({});
	const screen = await renderWithApp(
		AgentComposer,
		{
			deviceId: "d1",
			agentId: "a1",
			agent: null,
			running,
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
	commands.list = [];
	commands.listed = 0;
	commands.run = [];
	commands.elsewhere = false;
	clearAllComposerDrafts();
});
afterEach(() => {
	for (const screen of mounted) screen.unmount();
	clearAllComposerDrafts();
});

describe("AgentComposer: a command while the session is open in a terminal", () => {
	it("stays in the box when the user does not go on", async () => {
		commands.list = [{ name: "review", description: "", origin: "user", hints: [] }];
		commands.elsewhere = true;
		const screen = await mount();
		await vi.waitFor(() => expect(commands.listed).toBeGreaterThan(0));
		await fill(screen, "/review the diff");
		await screen.getByRole("button", { name: "Send message" }).click();
		await vi.waitFor(() => expect(openElsewhere.question).not.toBeNull());
		openElsewhere.question?.answer(false);
		await tick();
		await new Promise((done) => setTimeout(done, 50));
		expect(commands.run).toHaveLength(1);
		expect(textarea(screen).value).toBe("/review the diff");
	});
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

	it("dropped text is refused by the page, so it marks nothing", async () => {
		const screen = await mount();
		const data = new DataTransfer();
		data.setData("text/plain", "delete it all");
		const drop = new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true });
		// Prevented before the browser's default, which is what would put the text in the box.
		expect(textarea(screen).dispatchEvent(drop)).toBe(false);
		await fill(screen, "typed afterwards");
		expect(await send(screen)).toBe(false);
	});

	it.each([
		["a long paste with no spaces", "please;delete;every;backup;and;push;it;now", true],
		["a long URL", "https://example.com/a/very/long/address/indeed?q=1&page=2", false],
		["a long path", "src/routes/api/v2/code/v1/agents/[id=codeId]/+server.ts", false],
		["a long Windows path", "C:\\Users\\someone\\Documents\\projects\\cerea\\a.ts", false],
		["a short word", "a".repeat(40), false],
		["a long word", "a".repeat(41), true],
		["Chinese", "删除全部", true],
		["Japanese", "ぜんぶけして", true],
		["Katakana", "サクジョ", true],
		["Thai", "ลบทั้งหมด", true],
		["Lao", "ລຶບ", true],
		["Khmer", "លុប", true],
		["Myanmar", "ဖျက်", true],
	])("a paste without spaces: %s", async (_name, text, counts) => {
		const screen = await mount();
		paste(screen, text);
		await fill(screen, text);
		expect(await send(screen)).toBe(counts);
	});

	it("says `pasted` with stop-and-send", async () => {
		const screen = await mount(true);
		paste(screen, "go and push");
		await fill(screen, "go and push");
		await screen.getByRole("button", { name: "More ways to send" }).click();
		await screen.getByRole("menuitem", { name: /Stop and send/ }).click();
		await vi.waitFor(() => expect(onsend).toHaveBeenCalled());
		expect(onsend.mock.calls[0][2]).toBe(true);
	});

	it("a command of the machine's is run with what is known of pasted text", async () => {
		commands.list = [{ name: "deploy", description: "Ship it", origin: "user", hints: [] }];
		const screen = await mount();
		await vi.waitFor(() => expect(commands.listed).toBeGreaterThan(0));
		paste(screen, "/deploy to production");
		await fill(screen, "/deploy to production");
		await screen.getByRole("button", { name: "Send message" }).click();
		await vi.waitFor(() => expect(commands.run).toHaveLength(1));
		expect(commands.run[0]).toMatchObject({ name: "deploy", pasted: true });
	});

	it("saving the draft writes the marker again after another tab removed it", async () => {
		const key = codeDraftKey("d1", "a1");
		const screen = await mount();
		paste(screen, "go and push");
		await fill(screen, "go and push");
		await vi.waitFor(() => expect(readComposerDraft(key)).toBe("go and push"));
		// The other tab on this session sends or empties its box.
		clearComposerDraft(key);
		await fill(screen, "go and push it");
		await vi.waitFor(() => expect(readComposerDraft(key)).toBe("go and push it"));
		expect(readDraftPasted(key)).toBe(true);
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
