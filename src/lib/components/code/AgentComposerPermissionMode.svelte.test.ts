import { describe, it, expect, vi, beforeEach } from "vitest";
import { page as browserPage } from "vitest/browser";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import AgentComposer from "./AgentComposer.svelte";
import { flagCodeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";

/**
 * The permission selector, Plan · Ask · Allow (Plan is the wire's `deny`): the session's blanket until
 * changed. What this file pins:
 * - it shows the machine's word (`agent.permissionMode`) and never a guess:
 *   a click sends one op and the segment moves only when the snapshot does;
 * - on a subagent it is disabled;
 * - it is absent without a word to show (an older machine) and while the
 *   sign-in is stale;
 * - it writes no rule: the one call is `setPermissionMode`;
 * - the details button beside it carries the exceptions count and opens the
 *   dialog for this session (which reads the rules itself), and is hidden
 *   on a subagent too.
 *
 * MOCK: `permissionMode` and the ceiling are the panel's reading of the frozen
 * contract with the agent half (feat/permission-selector-agent).
 */
const api = vi.hoisted(() => ({
	setPermissionMode: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
	getPermissionRules: vi.fn(
		async (): Promise<{
			rules: unknown[];
			savedApprovals: Array<Record<string, unknown>>;
			ceiling: Record<string, string>;
		}> => ({ rules: [], savedApprovals: [], ceiling: {} })
	),
	setAgentMode: vi.fn(async (..._args: unknown[]) => ({})),
	removeSavedApproval: vi.fn(async () => ({ ok: true })),
	respondPermission: vi.fn(async () => ({ ok: true })),
}));

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listAgentCommands: async () => ({ commands: [] }),
	...api,
}));

function session(over: Partial<CodeAgentSession> = {}): CodeAgentSession {
	return {
		id: "a1",
		workspaceId: "w1",
		title: "Build it",
		provider: "opencode",
		state: "idle",
		updatedAt: "2026-10-03T00:00:00Z",
		modeId: null,
		modelId: null,
		permissionMode: "ask",
		...over,
	};
}

function mount(
	agent: CodeAgentSession | null,
	extra: {
		permissionExceptions?: number;
		modes?: Array<{ id: string; label: string; description: string }> | null;
		onchanged?: () => void;
		onpermissionchanged?: () => void;
		planSupported?: boolean;
	} = {}
) {
	return renderWithApp(AgentComposer, {
		deviceId: "d1",
		agentId: "a1",
		agent,
		running: false,
		onsend: async () => {},
		onstop: async () => true,
		onchanged: () => {},
		...extra,
	});
}

const MODES = [
	{ id: "build", label: "build", description: "" },
	{ id: "plan", label: "plan", description: "" },
];

const segment = (screen: Awaited<ReturnType<typeof mount>>, mode: string) =>
	screen.getByTestId(`permission-mode-${mode}`);

beforeEach(async () => {
	vi.clearAllMocks();
	resetCodeReauth();
	await browserPage.viewport(1200, 800);
});

describe("the permission selector", () => {
	it("does not offer Plan for an agent that cannot be held to it", async () => {
		const screen = await mount(session(), { planSupported: false });
		await expect.element(segment(screen, "ask")).toBeInTheDocument();
		await expect.element(segment(screen, "deny")).not.toBeInTheDocument();
	});

	it("is four segments, Plan · Ask · Auto · Allow, with the machine's word selected", async () => {
		const screen = await mount(session({ permissionMode: "allow" }));
		const group = screen.getByRole("radiogroup", { name: "Permission for this session" });
		await expect.element(group).toBeVisible();
		const radios = group.getByRole("radio").elements();
		expect(radios.map((el) => el.textContent?.trim())).toEqual(["Plan", "Ask", "Auto", "Allow"]);
		await expect.element(segment(screen, "allow")).toHaveAttribute("aria-checked", "true");
		await expect.element(segment(screen, "ask")).toHaveAttribute("aria-checked", "false");
		await expect.element(segment(screen, "deny")).toHaveAttribute("aria-checked", "false");
	});

	for (const mode of ["deny", "ask", "allow"] as const) {
		it(`shows ${mode} when that is the machine's word, and only that`, async () => {
			const screen = await mount(session({ permissionMode: mode }));
			await expect.element(segment(screen, mode)).toHaveAttribute("aria-checked", "true");
			for (const other of (["deny", "ask", "allow"] as const).filter((m) => m !== mode)) {
				await expect.element(segment(screen, other)).toHaveAttribute("aria-checked", "false");
			}
		});
	}

	it("sends one op and nothing else, and does not move until the snapshot does", async () => {
		const onpermissionchanged = vi.fn();
		const screen = await mount(session({ permissionMode: "ask" }), { onpermissionchanged });
		await segment(screen, "deny").click();
		await vi.waitFor(() => expect(api.setPermissionMode).toHaveBeenCalledTimes(1));
		expect(api.setPermissionMode).toHaveBeenCalledWith("d1", "a1", "deny", { auto: false });
		await vi.waitFor(() => expect(onpermissionchanged).toHaveBeenCalledTimes(1));
		// The parent has not re-read: the machine's word is still Ask.
		await expect.element(segment(screen, "ask")).toHaveAttribute("aria-checked", "true");
		await expect.element(segment(screen, "deny")).toHaveAttribute("aria-checked", "false");
		expect(api.getPermissionRules).not.toHaveBeenCalled();
		expect(api.removeSavedApproval).not.toHaveBeenCalled();
		expect(api.respondPermission).not.toHaveBeenCalled();
		// Once the snapshot says Deny, it moves.
		await screen.rerender({ agent: session({ permissionMode: "deny" }) });
		await expect.element(segment(screen, "deny")).toHaveAttribute("aria-checked", "true");
	});

	it("falls back to onchanged when the parent gives no permission callback", async () => {
		const onchanged = vi.fn();
		const screen = await mount(session(), { onchanged });
		await segment(screen, "allow").click();
		await vi.waitFor(() => expect(onchanged).toHaveBeenCalledTimes(1));
	});

	it("does not send when the clicked segment is already the machine's word", async () => {
		const screen = await mount(session({ permissionMode: "ask" }));
		await segment(screen, "ask").click();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(api.setPermissionMode).not.toHaveBeenCalled();
	});

	it("shows the machine's refusal in the pill row, and does not move", async () => {
		api.setPermissionMode.mockRejectedValueOnce(new Error("a subagent follows its root"));
		const screen = await mount(session());
		await segment(screen, "allow").click();
		await expect.element(screen.getByText("a subagent follows its root")).toBeVisible();
		await expect.element(segment(screen, "ask")).toHaveAttribute("aria-checked", "true");
	});

	it("writes no summary line beside the selector, under any mode", async () => {
		for (const permissionMode of ["deny", "ask", "allow"] as const) {
			const screen = await mount(session({ permissionMode }));
			await expect.element(segment(screen, permissionMode)).toBeVisible();
			expect(screen.getByTestId("permission-mode-note").elements()).toHaveLength(0);
			screen.unmount();
		}
	});

	it("under Allow, says subagents follow it on the segment's tooltip", async () => {
		const screen = await mount(session({ permissionMode: "allow" }));
		await expect.element(segment(screen, "allow")).toHaveAttribute("aria-checked", "true");
		// The Allow segment's own tooltip says subagents follow it (no first-turn caveat since 0.3.10).
		const title = segment(screen, "allow").element().getAttribute("title") ?? "";
		expect(title).toContain("New subagents follow it too");
		expect(title).not.toContain("first turn");
	});

	it("says on Allow's tooltip that nothing is ever asked, and what is refused", async () => {
		const screen = await mount(session());
		const title = segment(screen, "allow").element().getAttribute("title") ?? "";
		expect(title).toContain("Everything runs without asking");
		expect(title).toContain("refused");
		expect(segment(screen, "ask").element().getAttribute("title")).toContain("Reading is allowed");
	});

	it("is disabled on a subagent, showing its root's word", async () => {
		const screen = await mount(session({ parentId: "root-1", permissionMode: "deny" }));
		await expect.element(segment(screen, "deny")).toHaveAttribute("aria-checked", "true");
		for (const mode of ["deny", "ask", "auto", "allow"]) {
			await expect.element(segment(screen, mode)).toBeDisabled();
		}
		expect(api.setPermissionMode).not.toHaveBeenCalled();
	});

	it("is absent when the machine gave no word (an older galopin)", async () => {
		const older = await mount(session({ permissionMode: undefined }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(older.getByTestId("permission-mode").elements()).toHaveLength(0);
	});

	it("is absent when the snapshot read failed", async () => {
		const none = await mount(null);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(none.getByTestId("permission-mode").elements()).toHaveLength(0);
	});

	it("is hidden while the /code sign-in is stale", async () => {
		const screen = await mount(session());
		await expect.element(screen.getByTestId("permission-mode")).toBeVisible();
		flagCodeReauth();
		await vi.waitFor(() =>
			expect(screen.getByTestId("permission-mode").elements()).toHaveLength(0)
		);
	});

	it("has no Auto-accept pill any more, and no word of a responder", async () => {
		const screen = await mount(session());
		await expect.element(screen.getByTestId("permission-mode")).toBeVisible();
		expect(screen.getByRole("button", { name: /auto-accept/i }).elements()).toHaveLength(0);
		const text = screen.container.textContent ?? "";
		expect(text).not.toMatch(/auto-accept|responder/i);
	});
});

describe("the permission details button", () => {
	const oneApproval = {
		rules: [],
		savedApprovals: [{ id: "ex_1", permission: "bash", patterns: ["ls"], removable: true }],
		ceiling: {},
	};

	it("sits beside the selector, carries the exceptions count, and opens the dialog for this session", async () => {
		api.getPermissionRules.mockResolvedValueOnce(oneApproval);
		const screen = await mount(session(), { permissionExceptions: 2 });
		const button = screen.getByRole("button", { name: "Permissions: Ask" });
		await expect.element(button).toBeVisible();
		await expect.element(button).toMatchTextContent("2");

		await button.click();
		await expect.element(screen.getByTestId("permissions-detail")).toBeVisible();
		await expect.element(screen.getByRole("heading", { name: "Permissions" })).toBeVisible();
		// The dialog read THIS session's rules itself.
		await vi.waitFor(() => expect(api.getPermissionRules).toHaveBeenCalledWith("d1", "a1"));
	});

	it("carries no count without exceptions", async () => {
		const screen = await mount(session(), { permissionExceptions: 0 });
		const button = screen.getByRole("button", { name: "Permissions: Ask" });
		await expect.element(button).toBeVisible();
		expect(button.element().textContent?.trim()).toBe("");
	});

	it("is hidden on a subagent", async () => {
		const screen = await mount(session({ parentId: "root-1" }), { permissionExceptions: 1 });
		await expect.element(screen.getByTestId("permission-mode")).toBeVisible();
		expect(screen.getByRole("button", { name: "Permissions: Ask" }).elements()).toHaveLength(0);
	});

	it("is hidden while the /code sign-in is stale", async () => {
		const screen = await mount(session(), { permissionExceptions: 1 });
		await expect.element(screen.getByTestId("permission-details")).toBeVisible();
		flagCodeReauth();
		await vi.waitFor(() =>
			expect(screen.getByTestId("permission-details").elements()).toHaveLength(0)
		);
	});

	it("after a Remove the dialog re-reads and the parent re-reads with it", async () => {
		const onpermissionchanged = vi.fn();
		api.getPermissionRules.mockResolvedValueOnce(oneApproval);
		const screen = await mount(session(), { permissionExceptions: 1, onpermissionchanged });
		await screen.getByTestId("permission-details").click();
		await expect.element(screen.getByTestId("permissions-detail")).toBeVisible();
		await screen.getByRole("button", { name: "Remove exception for bash" }).click();

		await vi.waitFor(() =>
			expect(api.removeSavedApproval).toHaveBeenCalledWith("d1", "a1", "ex_1")
		);
		await vi.waitFor(() => expect(onpermissionchanged).toHaveBeenCalledTimes(1));
		// One read on open, one after the removal: the dialog's own re-read.
		await vi.waitFor(() => expect(api.getPermissionRules).toHaveBeenCalledTimes(2));
	});
});

describe("the selector drives the build and plan agents", () => {
	const MODE_PILL = "[title^='How much the agent may do on its own']";

	it("Plan switches a build session to the plan agent, after the word is set", async () => {
		const screen = await mount(session({ permissionMode: "ask", modeId: "build" }), {
			modes: MODES,
		});
		await segment(screen, "deny").click();
		await vi.waitFor(() =>
			expect(api.setPermissionMode).toHaveBeenCalledWith("d1", "a1", "deny", { auto: false })
		);
		await vi.waitFor(() => expect(api.setAgentMode).toHaveBeenCalledWith("d1", "a1", "plan"));
	});

	it("Ask and Allow switch a plan session back to build", async () => {
		const screen = await mount(session({ permissionMode: "deny", modeId: "plan" }), {
			modes: MODES,
		});
		await segment(screen, "allow").click();
		await vi.waitFor(() => expect(api.setAgentMode).toHaveBeenCalledWith("d1", "a1", "build"));
	});

	it("never switches away a custom agent the person picked", async () => {
		const modes = [...MODES, { id: "reviewer", label: "reviewer", description: "" }];
		const screen = await mount(session({ permissionMode: "ask", modeId: "reviewer" }), { modes });
		await segment(screen, "deny").click();
		await vi.waitFor(() => expect(api.setPermissionMode).toHaveBeenCalledTimes(1));
		expect(api.setAgentMode).not.toHaveBeenCalled();
	});

	it("hides the agent picker when only build and plan exist, and keeps it for a custom agent", async () => {
		const only = await mount(session({ modeId: "build" }), { modes: MODES });
		await expect.element(segment(only, "ask")).toBeVisible();
		expect(document.querySelector(MODE_PILL)).toBeNull();
		only.unmount();
		const withCustom = await mount(session({ modeId: "build" }), {
			modes: [...MODES, { id: "reviewer", label: "reviewer", description: "" }],
		});
		await expect.element(segment(withCustom, "ask")).toBeVisible();
		expect(document.querySelector(MODE_PILL)).not.toBeNull();
	});
});

describe("the mode pill beside the selector", () => {
	const modes = ["ask", "approve", "chat", "plan", "build"].map((id) => ({
		id,
		label: id,
		description: "",
	}));
	const pill = () => document.querySelector('[title^="How much the agent may do on its own"]');

	it.each([
		["opencode", "build", [...modes, { id: "review", label: "review", description: "" }], true],
		["opencode", "build", MODES, false],
		["acp:@mistralai/mistral-vibe", "ask", modes, false],
		["acp:goose", "approve", modes, false],
		["acp:goose", "chat", modes, true],
		["acp:claude", "plan", modes, true],
	])("%s in %s: shown %#", async (provider, modeId, list, shown) => {
		const screen = await mount(session({ provider, modeId }), { modes: list });
		await expect.element(segment(screen, "ask")).toBeVisible();
		expect(pill() !== null).toBe(shown);
	});
});
