/**
 * The composer while a reply runs (ADR 0172): a message can be sent and waits, "Stop and send"
 * sits beside it, and what waits is listed above the box.
 */
import ChatWindow from "./ChatWindow.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { describe, it, expect, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage, userEvent } from "vitest/browser";
import { CONVERSATIONS_CONTEXT_KEY } from "#lib/stores/conversations.svelte.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));
vi.mock("#lib/stores/mcpServers.ts", async () => {
	const { writable, derived } = await import("svelte/store");
	const { vi } = await import("vitest");
	const allMcpServers = writable([]);
	const selectedServerIds = writable(new Set<string>());
	const enabledServers = derived([allMcpServers, selectedServerIds], ([$a, $s]) =>
		($a as { id: string }[]).filter((s) => ($s as Set<string>).has(s.id))
	);
	return {
		allMcpServers,
		selectedServerIds,
		enabledServers,
		enabledServersCount: derived(enabledServers, ($enabled) => ($enabled as unknown[]).length),
		mcpServersLoaded: writable(true),
		toggleServer: vi.fn(),
		disableAllServers: vi.fn(),
		healthCheckServer: vi.fn(async () => ({ status: "unknown" })),
	};
});
vi.mock("#lib/stores/mcpConnectors.ts", async () => {
	const { writable, derived } = await import("svelte/store");
	const { vi } = await import("vitest");
	const connectors = writable([]);
	const selectedConnectorIds = writable(new Set<string>());
	const enabledConnectors = derived([connectors, selectedConnectorIds], ([$a, $s]) =>
		($a as { id: string }[]).filter((c) => ($s as Set<string>).has(c.id))
	);
	return {
		connectors,
		connectorsLoaded: writable(true),
		connectorsFailed: writable(false),
		selectedConnectorIds,
		enabledConnectors,
		enabledConnectorsCount: derived(enabledConnectors, ($e) => ($e as unknown[]).length),
		totalEnabledMcpCount: derived(enabledConnectors, () => 0),
		refreshConnectors: vi.fn(async () => {}),
		toggleConnector: vi.fn(),
		disableAllConnectors: vi.fn(),
		selectConnector: vi.fn(),
		migrateCustomServers: vi.fn(async () => 0),
		addConnector: vi.fn(async () => ({})),
	};
});

afterEach(() => (document.body.innerHTML = ""));

const model = { id: "m", name: "M", providers: [] } as never;

async function mount(props: Record<string, unknown>, width = 1280) {
	await browserPage.viewport(width, 800);
	return renderWithApp(
		ChatWindow,
		// Not spread: a bound prop is a getter and a setter.
		Object.defineProperties(
			{ messages: [], models: [model], currentModel: model, conversationTitle: "T" },
			Object.getOwnPropertyDescriptors(props)
		),
		{
			page: { route: { id: "/conversation/[id]" }, params: { id: "conv-waiting" }, data: {} },
			context: new Map<unknown, unknown>([
				["settings", writable({ directPaste: false })],
				[CONVERSATIONS_CONTEXT_KEY, { list: [] }],
			]),
		}
	);
}

const box = () => document.querySelector("textarea") as HTMLTextAreaElement;
const button = (name: string) => browserPage.getByRole("button", { name, exact: true });
/** A real click on the button, whatever floats over it in the cut-down test layout. */
const press = async (name: string) => {
	await expect.element(button(name)).toBeEnabled();
	(button(name).element() as HTMLElement).click();
};

async function type(text: string) {
	await expect.poll(box).toBeTruthy();
	await userEvent.fill(box(), text);
}

describe("the chat composer while a reply runs", () => {
	it.each([1280, 390])("sends to wait, with Stop beside it, at %ipx", async (width) => {
		const onmessage = vi.fn();
		const onqueue = vi.fn();
		await mount({ loading: true, onmessage, onqueue, onstopandsend: vi.fn() }, width);
		await expect.element(button("Stop generating")).toBeVisible();

		await type("and then this");
		await press("Send message");

		expect(onqueue).toHaveBeenCalledWith("and then this", undefined);
		expect(onmessage).not.toHaveBeenCalled();
		await expect.poll(() => box().value).toBe("");
	});

	it("waits the message on Enter", async () => {
		const onqueue = vi.fn();
		await mount({ loading: true, onqueue });
		await type("typed");
		await userEvent.keyboard("{Enter}");
		expect(onqueue).toHaveBeenCalledWith("typed", undefined);
	});

	it("keeps the text a callback puts back", async () => {
		const state = $state({ draft: "" });
		await mount({
			loading: true,
			get draft() {
				return state.draft;
			},
			set draft(value: string) {
				state.draft = value;
			},
			onqueue: (text: string) => (state.draft = text),
		});
		await type("not taken");
		await userEvent.keyboard("{Enter}");
		await expect.poll(() => box().value).toBe("not taken");
	});

	it("offers Stop and send", async () => {
		const onqueue = vi.fn();
		const onstopandsend = vi.fn();
		await mount({ loading: true, onqueue, onstopandsend });
		await type("instead");
		await press("More ways to send");
		await browserPage.getByRole("menuitem", { name: "Stop and send" }).click();
		expect(onstopandsend).toHaveBeenCalledWith("instead", undefined);
		expect(onqueue).not.toHaveBeenCalled();
	});

	it("has no menu and no Stop when nothing runs", async () => {
		const onmessage = vi.fn();
		await mount({ onmessage, onqueue: vi.fn(), onstopandsend: vi.fn() });
		await type("hello");
		expect(button("More ways to send").elements()).toHaveLength(0);
		await press("Send message");
		expect(onmessage).toHaveBeenCalledWith("hello", undefined);
	});

	it("waits as before where nothing can be queued", async () => {
		await mount({ loading: true, onqueue: vi.fn(), queueBlocked: true });
		await expect.element(button("Stop generating")).toBeVisible();
		expect(button("Send message").elements()).toHaveLength(0);
	});

	it("lists what waits above the box", async () => {
		const onwaitingedit = vi.fn();
		const onwaitingcancel = vi.fn();
		await mount({
			loading: true,
			onqueue: vi.fn(),
			waiting: [{ id: "w1", text: "waiting one", files: 0, busy: false }],
			onwaitingedit,
			onwaitingcancel,
		});
		await expect.element(browserPage.getByText("waiting one")).toBeVisible();
		await press("Edit this message");
		await press("Cancel this message");
		expect(onwaitingedit).toHaveBeenCalledWith("w1");
		expect(onwaitingcancel).toHaveBeenCalledWith("w1");
	});
});
