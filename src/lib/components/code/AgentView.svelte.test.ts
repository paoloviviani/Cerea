import { describe, it, expect, vi, beforeEach } from "vitest";
import { page as browserPage, userEvent } from "vitest/browser";
import { readable } from "svelte/store";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { render } from "vitest-browser-svelte";
import MobileNav from "#lib/components/MobileNav.svelte";
import AgentView from "./AgentView.svelte";
import { uploadAttachments } from "#lib/utils/apiSend.ts";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { MessageElicitationUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { permissionToElicitation } from "#lib/utils/codeInboxCards.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import type { PlanStep } from "#lib/types/Plan.ts";
import { AgentTimeline } from "#lib/code/agentTimeline.ts";
import { isAnsweredInPanel } from "#lib/stores/codeAsks.svelte.ts";
import {
	clearTranscripts,
	getTranscript,
	transcriptKey,
} from "#lib/stores/agentTranscriptCache.ts";

/**
 * The machine is a fake: the stream is a gate the test opens with the frames
 * it wants, and the api answers only what the header needs. What is under test
 * is the view's own decision about when the Tasks pane opens by itself.
 */
const fake = vi.hoisted(() => ({
	frames: [] as unknown[],
	release: null as null | (() => void),
	/** MOCK of the frozen contract with the agent half: the machine's word on
	 * the session's mode, its ceiling, and what the panel asked of it. */
	mode: "ask" as "deny" | "ask" | "allow",
	parentId: null as string | null,
	/** The machine's stale-Deny verdict for the session (an earlier Deny
	 * stuck in its stored rules). */
	staleDeny: false,
	/** The machine's stale-policy verdict (a deny the ceiling no longer
	 * imposes). */
	stalePolicy: false,
	ceiling: {} as Record<string, "ask" | "deny">,
	setCalls: [] as string[],
	/** Each subagent's own transcript, by session id (MOCK of the timeline route). */
	timelines: {} as Record<string, unknown[]>,
	ruleReads: 0,
	snapshotReads: 0,
	/** A background child counts as running until this many snapshot reads. */
	childRunningUntilRead: 0,
	/** The snapshot's command counts. */
	background: null as null | { running: number; persistent: number },
	/** End the mocked stream after the frames (no live tail, no marker):
	 * the `reauth_required`/`end` path a real EventSource can take. */
	endStream: false,
	/** Live frames the mocked stream yields after its history (see `push`). */
	live: [] as unknown[],
	wake: null as null | (() => void),
	/** Calls the rollback test expects the view to make. */
	reverts: [] as string[],
	/** Each `previewRevert` call, for the test to answer. */
	previews: [] as {
		messageId: string;
		resolve: (files: string[]) => void;
		reject: (err: Error) => void;
	}[],
	sends: [] as string[],
	sendIds: [] as string[],
	/** How many sends get no answer before one does. */
	sendsLost: 0,
	/** Runs before a send gets no answer. */
	beforeLoss: null as null | ((messageId: string) => Promise<void>),
	/** What each send said of pasted text. */
	sendsPasted: [] as Array<boolean | undefined>,
	/** Every `respondPermission` call's arguments, as the view made it. */
	replies: [] as unknown[][],
	/** What each model list read answers, in order; the last one repeats. */
	modelLists: [[]] as unknown[][],
	/** Snapshot reads that fail before the first good one. */
	snapshotFailures: 0,
	/** The session's own model, and whether it is known only once its history was read. */
	modelId: null as string | null,
	modelAfterHistory: false,
	historyRead: false,
}));

// The composer's MCP stores read `$env/dynamic/public` at module scope and
// fetch on import; no SvelteKit env or API exists in the browser project.
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/utils/apiSend.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/utils/apiSend.ts")>()),
	uploadAttachments: vi.fn(async () => []),
}));

vi.mock("#lib/codeAgentStream.ts", () => ({
	agentStreamUrl: () => "",
	async *codeAgentStream(_device: string, _agent: string, signal: AbortSignal) {
		// Held until the test says the frames have "arrived".
		await new Promise<void>((resolve) => {
			fake.release = resolve;
			signal.addEventListener("abort", () => resolve());
		});
		for (const frame of fake.frames) yield frame as AgentStreamUpdate;
		// The real bridge ends its history replay with this marker before
		// tailing (see the stream endpoint); the view gates its first paint
		// on it, so a test's frames are the history and need it too.
		fake.historyRead = true;
		yield { type: "historyDone" };
		if (fake.endStream) return;
		while (!signal.aborted) {
			while (fake.live.length > 0) yield fake.live.shift() as AgentStreamUpdate;
			await new Promise<void>((resolve) => {
				fake.wake = resolve;
				signal.addEventListener("abort", () => resolve());
			});
		}
	},
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	getAgent: async () => {
		fake.snapshotReads += 1;
		if (fake.snapshotFailures > 0) {
			fake.snapshotFailures -= 1;
			throw new Error("The computer did not answer");
		}
		return {
			agent: {
				id: "a1",
				workspaceId: "w1",
				title: "Build it",
				provider: "opencode",
				state: "idle",
				updatedAt: "2026-09-30T00:00:00Z",
				modeId: null,
				modelId: fake.modelAfterHistory && !fake.historyRead ? null : fake.modelId,
				permissionMode: fake.mode,
				parentId: fake.parentId,
				...(fake.staleDeny ? { staleDeny: true } : {}),
				...(fake.stalePolicy ? { stalePolicy: true } : {}),
				...(fake.background ? { background: fake.background } : {}),
				...(fake.childRunningUntilRead > 0
					? {
							childSummary: {
								children: 1,
								running: fake.snapshotReads <= fake.childRunningUntilRead ? 1 : 0,
								waiting: 0,
							},
						}
					: {}),
			},
			cwd: "/w",
			enrollmentExpired: false,
		};
	},
	fetchSubagentTimeline: async (_device: string, _agent: string, child: string) => ({
		updates: fake.timelines[child] ?? [],
	}),
	setPermissionMode: async (_device: string, _agent: string, mode: "deny" | "ask" | "allow") => {
		fake.setCalls.push(mode);
		fake.mode = mode;
		return { ok: true };
	},
	previewRevert: (_device: string, _agent: string, messageId: string) =>
		new Promise<{ files: string[] }>((resolve, reject) => {
			fake.previews.push({ messageId, resolve: (files) => resolve({ files }), reject });
		}),
	revertAgent: async (_device: string, _agent: string, messageId: string) => {
		fake.reverts.push(messageId);
		return { ok: true };
	},
	respondPermission: async (...args: unknown[]) => {
		fake.replies.push(args);
		return { ok: true };
	},
	messageArrived: async () => false,
	sendFollowUp: async (
		_device: string,
		_agent: string,
		text: string,
		messageId: string,
		_uploads?: string[],
		pasted?: boolean
	) => {
		fake.sends.push(text);
		fake.sendIds.push(messageId);
		fake.sendsPasted.push(pasted);
		if (fake.sendsLost-- > 0) {
			await fake.beforeLoss?.(messageId);
			throw new TypeError("offline");
		}
		return { ok: true };
	},
	listWorkspaces: async () => ({ workspaces: [] }),
	listSubagents: async () => ({ subagents: [] }),
	listProviderModes: async () => ({ modes: [] }),
	listProviderModels: async () => ({
		models: fake.modelLists.length > 1 ? fake.modelLists.shift() : fake.modelLists[0],
	}),
	// MOCK of the contract with the agent half: a read of opencode's rules.
	getPermissionRules: async () => {
		fake.ruleReads += 1;
		return {
			mode: fake.mode,
			rules: [
				{ permission: "edit", pattern: "*", action: "ask", source: "cerea" },
				{ permission: "bash", pattern: "*", action: "deny", source: "ceiling" },
				{ permission: "webfetch", pattern: "*", action: "allow", source: "opencode" },
			],
			savedApprovals: [{ id: "ex_1", permission: "edit", patterns: ["src/**"], removable: true }],
			ceiling: fake.ceiling,
		};
	},
}));

const plan = (steps: PlanStep[]) => ({
	type: MessageUpdateType.Plan,
	uuid: "agent-plan-a1",
	goal: steps[0]?.step ?? "",
	version: 1,
	steps,
});
const ACTIVE = plan([
	{ step: "write the view", status: "in_progress" },
	{ step: "ship", status: "pending" },
]);

function mount(agentId = "a1", backends?: unknown[], context?: Map<unknown, unknown>) {
	codeDeviceList.devices = [
		{ id: "d1", name: "Box", status: "paired", online: true, backends },
	] as typeof codeDeviceList.devices;
	codeDeviceList.loading = false;
	return renderWithApp(
		AgentView,
		{ deviceId: "d1", agentId, workspaceId: "w1" },
		context ? { context } : undefined
	);
}

/** A frame arriving after the history, on the live tail. */
function push(frame: unknown) {
	fake.live.push(frame);
	fake.wake?.();
}

async function arrive(frames: unknown[]) {
	await vi.waitFor(() => expect(fake.release).not.toBeNull());
	fake.frames = frames;
	fake.release?.();
}

beforeEach(() => {
	fake.frames = [];
	fake.release = null;
	fake.mode = "ask";
	fake.parentId = null;
	fake.staleDeny = false;
	fake.stalePolicy = false;
	fake.ceiling = {};
	fake.setCalls = [];
	fake.timelines = {};
	fake.ruleReads = 0;
	fake.snapshotReads = 0;
	fake.childRunningUntilRead = 0;
	fake.background = null;
	fake.endStream = false;
	fake.live = [];
	fake.wake = null;
	fake.reverts = [];
	fake.previews = [];
	fake.sends = [];
	fake.sendIds = [];
	fake.sendsLost = 0;
	fake.beforeLoss = null;
	fake.sendsPasted = [];
	fake.modelLists = [[]];
	fake.snapshotFailures = 0;
	fake.modelId = null;
	fake.modelAfterHistory = false;
	fake.historyRead = false;
	clearTranscripts();
	sidePane.reset();
});

describe("AgentView Tasks pane", () => {
	it("opens itself once for an active list on a wide screen, and stays closed after a close", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		expect(sidePane.open).toBe(false);
		await arrive([ACTIVE]);
		await expect.element(screen.getByTestId("code-tasks")).toBeVisible();
		expect(sidePane.view).toBe("tasks");

		// The person closes it: the same list does not bring it back, even as
		// it moves along (same session, same first item).
		sidePane.close();
		fake.frames = [];
		await expect.element(screen.getByRole("button", { name: "Tasks 0/2" })).toBeVisible();
		expect(sidePane.open).toBe(false);
	});

	it("never replaces a view that is already open, and does not come back when it closes", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		sidePane.openDiff();
		await arrive([ACTIVE]);
		await expect.element(screen.getByRole("button", { name: "Tasks 0/2" })).toBeVisible();
		expect(sidePane.view).toBe("diff");
		expect(sidePane.open).toBe(true);

		sidePane.close();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(sidePane.open).toBe(false);
	});

	it("never opens on a narrow viewport", async () => {
		await browserPage.viewport(400, 800);
		const screen = await mount();
		await render(MobileNav, { title: "" });
		await arrive([ACTIVE]);
		// On a phone the header lives in the one top bar, not in a row of its own.
		const header = screen.getByTestId("agent-header").element() as HTMLElement;
		expect(header.closest("nav")).not.toBeNull();
		// A phone folds the panels behind one button; the sheet lists them with
		// their words and the task progress.
		await expect.element(screen.getByRole("button", { name: "Tasks 0/2" })).not.toBeInTheDocument();
		await screen.getByRole("button", { name: "Panels" }).click();
		await expect.element(screen.getByRole("button", { name: "Tasks 0/2" })).toBeVisible();
		await expect.element(screen.getByRole("button", { name: "Changes" })).toBeVisible();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(sidePane.open).toBe(false);
	});

	it("does not open for a list that is finished, and the pill still counts it", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await arrive([plan([{ step: "done already", status: "completed" }])]);
		await expect.element(screen.getByRole("button", { name: "Tasks 1/1" })).toBeVisible();
		expect(sidePane.open).toBe(false);
	});
	it("the Tasks pane lists the plan's steps when opened", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await arrive([ACTIVE]);
		await expect.element(screen.getByTestId("code-tasks")).toBeVisible();
		await expect.element(screen.getByText("write the view")).toBeVisible();
		await expect.element(screen.getByText("ship")).toBeVisible();
	});
});

describe("AgentView model on the first open", () => {
	const LIST = [
		{ id: "gw/fast", label: "Fast one", isDefault: true },
		{ id: "gw/big", label: "Big one" },
	];
	const pill = (screen: Awaited<ReturnType<typeof mount>>, name: string) =>
		expect.element(screen.getByTitle(name, { exact: true }).first(), { timeout: 5000 });

	it("asks again when the computer first answers with a list that is still loading", async () => {
		await browserPage.viewport(1200, 800);
		fake.modelLists = [[], LIST];
		const screen = await mount();
		await pill(screen, "Fast one").toBeVisible();
	});

	it("asks again when the first read of the session fails", async () => {
		await browserPage.viewport(1200, 800);
		fake.modelLists = [LIST];
		fake.snapshotFailures = 1;
		const screen = await mount();
		await pill(screen, "Fast one").toBeVisible();
	});

	it("keeps what it showed when a later read fails", async () => {
		await browserPage.viewport(1200, 800);
		fake.modelLists = [LIST];
		const screen = await mount();
		await pill(screen, "Fast one").toBeVisible();
		const reads = fake.snapshotReads;
		fake.snapshotFailures = 1;
		// The end of the history re-reads a session that named no model.
		await arrive([]);
		await vi.waitFor(() => expect(fake.snapshotReads).toBeGreaterThan(reads));
		await vi.waitFor(() => expect(fake.snapshotFailures).toBe(0));
		await new Promise((resolve) => setTimeout(resolve, 50));
		await expect.element(screen.getByTestId("permission-mode-ask")).toBeVisible();
		await pill(screen, "Fast one").toBeVisible();
	});

	it("names the session's own model once reading its history made the computer open it", async () => {
		await browserPage.viewport(1200, 800);
		fake.modelLists = [LIST];
		fake.modelId = "gw/big";
		fake.modelAfterHistory = true;
		const screen = await mount();
		await pill(screen, "Fast one").toBeVisible();
		await arrive([]);
		await pill(screen, "Big one").toBeVisible();
	});
});

describe("AgentView stale-Deny banner", () => {
	it("names the stuck Deny and the way out when the session reports one", async () => {
		await browserPage.viewport(1200, 800);
		fake.staleDeny = true;
		const screen = await mount();
		await expect
			.element(screen.getByTestId("stale-deny"))
			.toMatchTextContent("Start a new session to use subagents");
	});

	it("shows nothing when the session reports none", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.getByTestId("stale-deny").elements()).toHaveLength(0);
		expect(screen.getByTestId("stale-policy").elements()).toHaveLength(0);
	});

	it("names the stuck machine policy when the session reports one", async () => {
		await browserPage.viewport(1200, 800);
		fake.stalePolicy = true;
		const screen = await mount();
		await expect
			.element(screen.getByTestId("stale-policy"))
			.toMatchTextContent("This session still carries an earlier policy");
		expect(screen.getByTestId("stale-deny").elements()).toHaveLength(0);
	});
});

describe("AgentView Permissions strip", () => {
	it("no longer holds the permissions line: the strip has no permission rows at all", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.getByTestId("permissions-line").elements()).toHaveLength(0);
		expect(screen.getByTestId("permission-summary").elements()).toHaveLength(0);
		expect(screen.getByTestId("permissions-detail").elements()).toHaveLength(0);
	});
});

describe("AgentView permission selector", () => {
	it("shows the machine's word, and changing it sends the op then re-reads the snapshot and the rules", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		const group = screen.getByRole("radiogroup", { name: "Permission for this session" });
		await expect.element(group).toBeVisible();
		await expect
			.element(screen.getByTestId("permission-mode-ask"))
			.toHaveAttribute("aria-checked", "true");
		await vi.waitFor(() => expect(fake.ruleReads).toBeGreaterThan(0));
		const reads = fake.ruleReads;
		const snapshots = fake.snapshotReads;

		// Dispatched on the element: this harness renders the view without the
		// page's own `pointer-events-auto` composer shell, so a pointer-driven
		// click lands on the view's `pointer-events-none` root (the composer's own
		// specs click it with a real pointer).
		(screen.getByTestId("permission-mode-allow").element() as HTMLElement).click();
		await vi.waitFor(() => expect(fake.setCalls).toEqual(["allow"]));
		// Not claimed from the click: claimed once the snapshot says so.
		await expect
			.element(screen.getByTestId("permission-mode-allow"))
			.toHaveAttribute("aria-checked", "true");
		await expect
			.element(screen.getByTestId("permission-mode-ask"))
			.toHaveAttribute("aria-checked", "false");
		expect(fake.snapshotReads).toBeGreaterThan(snapshots);
		expect(fake.ruleReads).toBeGreaterThan(reads);
	});

	it("is disabled on a subagent's view", async () => {
		await browserPage.viewport(1200, 800);
		fake.parentId = "root-1";
		fake.mode = "deny";
		const screen = await mount();
		await expect
			.element(screen.getByTestId("permission-mode-deny"))
			.toHaveAttribute("aria-checked", "true");
		await expect.element(screen.getByTestId("permission-mode-allow")).toBeDisabled();
		expect(fake.setCalls).toEqual([]);
	});

	it("offers the card's Always button for a key the ceiling caps as well as for one it does not", async () => {
		await browserPage.viewport(1200, 800);
		fake.ceiling = { bash: "ask" };
		const screen = await mount();
		await vi.waitFor(() => expect(fake.ruleReads).toBeGreaterThan(0));
		const ask = (id: string, tool: string) => ({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: permissionToElicitation({
				id,
				sessionId: "a1",
				tool,
				title: `run ${tool}`,
				patterns: ["x"],
				metadata: {},
				always: ["x"],
			}),
		});
		await arrive([ask("p-bash", "bash"), ask("p-edit", "edit")]);
		await expect
			.element(screen.getByRole("button", { name: "Always allow edits to this file" }))
			.toBeVisible();
		// Both cards have it: edit's reads "Always allow edits", the capped bash's
		// plain "Always allow" (a human's always is stored over an ask limit).
		expect(
			screen.getByRole("button", { name: "Always allow edits to this file" }).elements()
		).toHaveLength(1);
		expect(
			screen.getByRole("button", { name: "Always allow (this session)" }).elements()
		).toHaveLength(1);
		expect(screen.getByRole("button", { name: "Allow once" }).elements()).toHaveLength(2);
	});

	describe("answering a relay card (ADR 0121)", () => {
		const relayView = {
			approvable: true,
			ticket: "a1b2c3hash",
			op: "send",
			hop: 1,
			caller: { computer: "Desk", workspace: "api", session: "Migrate" },
			target: { computer: "Laptop", workspace: "site", session: "Docs" },
			text: "please review",
		};
		const ask = (id: string, metadata: Record<string, unknown>) => ({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: permissionToElicitation({
				id,
				sessionId: "a1",
				tool: "session_send",
				title: "x",
				patterns: [],
				metadata,
				always: [],
			}),
		});

		it("sends the ticket the card carried back with the answer", async () => {
			await browserPage.viewport(1200, 800);
			fake.replies = [];
			const screen = await mount();
			await vi.waitFor(() => expect(fake.ruleReads).toBeGreaterThan(0));
			await arrive([ask("gp_r1", { relay: relayView })]);
			await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
			(screen.getByRole("button", { name: "Allow once" }).element() as HTMLElement).click();
			await vi.waitFor(() =>
				expect(fake.replies).toEqual([["d1", "a1", "gp_r1", "once", undefined, "a1b2c3hash"]])
			);
		});

		it("calls it exactly as before for a card that is not a relay card", async () => {
			await browserPage.viewport(1200, 800);
			fake.replies = [];
			const screen = await mount();
			await vi.waitFor(() => expect(fake.ruleReads).toBeGreaterThan(0));
			await arrive([ask("p-plain", {})]);
			await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
			(screen.getByRole("button", { name: "Allow once" }).element() as HTMLElement).click();
			await vi.waitFor(() => expect(fake.replies).toHaveLength(1));
			expect(fake.replies[0]).toEqual(["d1", "a1", "p-plain", "once", undefined]);
		});
	});

	describe("a new subagent's first turn", () => {
		const childAsk = (id: string, child: string) => ({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: permissionToElicitation(
				{
					id,
					sessionId: child,
					tool: "edit",
					title: "write a file",
					patterns: ["x"],
					metadata: {},
					always: [],
				},
				{ childId: child, childTitle: "Researcher" }
			),
		});

		it("is named on a subagent's ask while that subagent has had only its starting prompt", async () => {
			await browserPage.viewport(1200, 800);
			fake.mode = "allow";
			fake.timelines = { "child-1": [{ type: "user", text: "look around" }] };
			const screen = await mount();
			await arrive([childAsk("p-1", "child-1")]);
			await expect
				.element(screen.getByTestId("first-turn-chip"))
				.toMatchTextContent("New subagent · first turn asks");
		});

		it("is not named once the subagent has had another turn", async () => {
			await browserPage.viewport(1200, 800);
			fake.mode = "allow";
			fake.timelines = {
				"child-1": [
					{ type: "user", text: "look around" },
					{ type: "user", text: "now this" },
				],
			};
			const screen = await mount();
			await arrive([childAsk("p-1", "child-1")]);
			await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(screen.getByTestId("first-turn-chip").elements()).toHaveLength(0);
		});

		it("is not named on the main session's own ask", async () => {
			await browserPage.viewport(1200, 800);
			fake.mode = "allow";
			const screen = await mount();
			await arrive([
				{
					type: MessageUpdateType.Elicitation,
					subtype: MessageElicitationUpdateType.Request,
					request: permissionToElicitation({
						id: "p-root",
						sessionId: "a1",
						tool: "edit",
						title: "write a file",
						patterns: ["x"],
						metadata: {},
						always: [],
					}),
				},
			]);
			await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(screen.getByTestId("first-turn-chip").elements()).toHaveLength(0);
		});
	});
});

describe("AgentView background banner", () => {
	it("clears when the child finishes, even if its last signal lands just after a poll", async () => {
		await browserPage.viewport(1200, 800);
		fake.childRunningUntilRead = 1000;
		const screen = await mount();
		await expect
			.element(screen.getByText("A subagent is still running in the background."))
			.toBeVisible();
		// The next read after the first activity frame still says running; the one
		// after the second (held until the throttle window ends) says it is done.
		fake.childRunningUntilRead = fake.snapshotReads + 1;
		await arrive([
			{ type: "childActivity", childId: "c1" },
			{ type: "childActivity", childId: "c1" },
		]);
		await expect
			.element(screen.getByText("A subagent is still running in the background."))
			.not.toBeInTheDocument();
	});
});

describe("AgentView background commands", () => {
	it("says subagents and commands in one sentence, and what was left running", async () => {
		await browserPage.viewport(1200, 800);
		fake.childRunningUntilRead = 1000;
		fake.background = { running: 2, persistent: 1 };
		const screen = await mount();
		await expect
			.element(screen.getByTestId("background-running"))
			.toHaveTextContent(
				"1 subagent and 2 commands are still running in the background. 1 command was left running."
			);
	});

	it("follows the counts as they change, and shows no dot for commands left running", async () => {
		await browserPage.viewport(1200, 800);
		fake.background = { running: 1, persistent: 0 };
		const screen = await mount();
		await expect
			.element(screen.getByText("A command is still running in the background."))
			.toBeVisible();
		fake.background = { running: 0, persistent: 1 };
		await arrive([{ type: "backgroundWork", running: 0, persistent: 1 }]);
		await expect
			.element(screen.getByTestId("background-left"))
			.toHaveTextContent("1 command was left running.");
		await expect.element(screen.getByTestId("background-running")).not.toBeInTheDocument();
		expect(screen.getByTestId("background-left").element().querySelector("span")).toBeNull();
	});
});

describe("AgentView stream", () => {
	it("is the one the waiting cards listen on, also outside a chat", async () => {
		await browserPage.viewport(1200, 800);
		await mount();
		await arrive([]);
		await vi.waitFor(() => expect(isAnsweredInPanel("d1", "a1")).toBe(true));
	});
});

describe("AgentView send with no answer", () => {
	it("keeps the draft, and sends the same message under the same id", async () => {
		await browserPage.viewport(1200, 800);
		fake.sendsLost = 1;
		const screen = await mount();
		await arrive([]);
		await expect.element(screen.getByPlaceholder("Follow up with the agent…")).toBeInTheDocument();
		// As in the permission selector's test: this harness has no shell that takes the pointer.
		const box = screen
			.getByPlaceholder("Follow up with the agent…")
			.element() as HTMLTextAreaElement;
		box.value = "do it";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		box.focus();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(fake.sends).toEqual(["do it"]));
		await vi.waitFor(() => expect(box.value).toBe("do it"));
		box.focus();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(fake.sends).toHaveLength(2));
		expect(fake.sendIds[0]).toMatch(/^[0-9a-f-]{36}$/);
		expect(fake.sendIds[1]).toBe(fake.sendIds[0]);
	});

	it("sends the same words as a new message once the session showed the first", async () => {
		await browserPage.viewport(1200, 800);
		fake.sendsLost = 1;
		const screen = await mount();
		const field = screen.getByPlaceholder("Follow up with the agent…");
		await arrive([]);
		await expect.element(field).toBeInTheDocument();
		const box = field.element() as HTMLTextAreaElement;
		box.value = "continue";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		box.focus();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(fake.sends).toHaveLength(1));
		await vi.waitFor(() => expect(box.value).toBe("continue"));
		shows(fake.sendIds[0]);
		await expect.element(screen.getByText("continue").first()).toBeVisible();
		box.focus();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(fake.sends).toHaveLength(2));
		expect(fake.sendIds[1]).not.toBe(fake.sendIds[0]);
	});

	/** The frames a session makes once it holds the message sent as `messageId`. */
	function shows(messageId: string) {
		const timeline = new AgentTimeline();
		timeline.apply("message", {
			message: {
				id: "m1",
				role: "user",
				messageId,
				createdAt: "2026-09-30T00:00:00Z",
				files: [],
				updates: [],
				parts: [{ id: "m1-p", type: "text", text: "continue", complete: true }],
			},
		});
		for (const frame of timeline.flush()) push(frame);
	}

	it.each([
		["in the transcript", (id: string) => shows(id)],
		["as waiting", (id: string) => push({ type: "queued", queued: [{ id, text: "continue" }] })],
	])("takes a message as sent when it showed %s before the send failed", async (_, show) => {
		await browserPage.viewport(1200, 800);
		fake.sendsLost = 1;
		fake.beforeLoss = async (id) => {
			show(id);
			await new Promise((resolve) => setTimeout(resolve, 200));
		};
		const screen = await mount();
		const field = screen.getByPlaceholder("Follow up with the agent…");
		await arrive([]);
		await expect.element(field).toBeInTheDocument();
		const box = field.element() as HTMLTextAreaElement;
		box.value = "continue";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		box.focus();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(fake.sends).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 500));
		// No draft kept, and nothing said to have failed.
		expect(box.value).toBe("");
		expect(screen.baseElement.textContent).not.toContain("offline");
	});
});

describe("AgentView fork action", () => {
	const boundary = (role: "user" | "assistant", messageId: string) => ({
		type: "messageBoundary",
		role,
		messageId,
	});
	const echo = (text: string) => ({ type: "user", text });
	const stream = (token: string, partId: string) => ({
		type: MessageUpdateType.Stream,
		token,
		partId,
	});
	const turnState = (state: "running" | "done" | "failed") => ({
		type: MessageUpdateType.TurnState,
		state,
		serverNow: 0,
	});
	const forkButtons = (screen: { baseElement: HTMLElement }) =>
		screen.baseElement.querySelectorAll<HTMLButtonElement>('button[aria-label="Fork from here"]');

	it("offers the fork on every named assistant message of a finished multi-turn session", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		// A snapshot of a finished three-turn session; the first turn ran two
		// steps (two wire assistant messages, folded into one bubble).
		await arrive([
			boundary("user", "u1"),
			echo("first"),
			boundary("assistant", "a1"),
			stream("Step one. ", "p1"),
			boundary("assistant", "a1b"),
			stream("Step two.", "p2"),
			boundary("user", "u2"),
			echo("second"),
			boundary("assistant", "a2"),
			stream("Second.", "p3"),
			boundary("user", "u3"),
			echo("third"),
			boundary("assistant", "a3"),
			stream("Third.", "p4"),
			turnState("done"),
		]);
		await expect.element(screen.getByText("Third.")).toBeVisible();
		expect(forkButtons(screen)).toHaveLength(3);
	});

	it("still offers the fork when a later turn dies without an answer", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		// The next turn's busy beats its echo (the captured opencode order), so
		// the fold adopts turn one's finished message and sticks it at running
		// after its own done; the turn then dies before producing any part, and
		// the failure parks on that same message. The message's own turn state
		// now reads neither done nor done — the fork must still be offered.
		await arrive([
			boundary("user", "u1"),
			echo("first"),
			boundary("assistant", "a1"),
			stream("Answer one.", "p1"),
			turnState("done"),
			turnState("running"),
			boundary("user", "u2"),
			echo("second"),
			turnState("failed"),
		]);
		await expect.element(screen.getByText("Answer one.")).toBeVisible();
		expect(forkButtons(screen)).toHaveLength(1);
	});

	it("offers the fork on a finished answer while a later turn still runs", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await arrive([
			boundary("user", "u1"),
			echo("first"),
			boundary("assistant", "a1"),
			stream("First.", "p1"),
			turnState("done"),
			boundary("user", "u2"),
			echo("second"),
			boundary("assistant", "a2"),
			stream("Working...", "p2"),
			turnState("running"),
		]);
		await expect.element(screen.getByText("Working...")).toBeVisible();
		// The finished answer keeps its action; only the streaming one hides it.
		expect(forkButtons(screen)).toHaveLength(1);
		const streaming = [
			...screen.baseElement.querySelectorAll<HTMLElement>('[data-message-role="assistant"]'),
		].find((el) => el.textContent?.includes("Working..."));
		expect(streaming?.querySelector('button[aria-label="Fork from here"]')).toBeNull();
	});
});

describe("AgentView transcript loading", () => {
	it("says a locked session is open in a terminal, in the transcript's place, and retries", async () => {
		const sentence = "This session is open in a terminal. Close it there, then try again.";
		fake.frames = [{ type: "openElsewhere", message: sentence }];
		fake.endStream = true;
		await browserPage.viewport(1200, 800);
		await mount();
		await vi.waitFor(() => expect(fake.release).toBeTruthy());
		fake.release?.();
		await expect.element(browserPage.getByTestId("session-locked")).toHaveTextContent(sentence);
		await expect.element(browserPage.getByTestId("session-locked")).toBeVisible();
		fake.frames = [];
		fake.release = null;
		// The view has no height of its own here, so a pointer click would miss; the
		// browser test clicks it in the app.
		(browserPage.getByRole("button", { name: "Retry" }).element() as HTMLElement).click();
		await vi.waitFor(() => expect(fake.release).toBeTruthy());
		await expect.element(browserPage.getByTestId("session-locked")).not.toBeInTheDocument();
	});

	it("shows a loading state until the history lands, then the whole transcript", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		// The stream is held: nothing has arrived yet, and the pane must say
		// so — not the empty-session introduction, and not a blank pane.
		await expect.element(screen.getByTestId("transcript-loading")).toBeVisible();
		await expect.element(screen.getByText("Loading session…")).toBeVisible();
		await expect.element(screen.getByText("Ready when you are")).not.toBeInTheDocument();
		// Folded while gated: no half-built transcript leaks either.
		await arrive([
			{ type: "user", text: "the first prompt" },
			{ type: "stream", token: "an answer" },
			{ type: "turnState", state: "done", serverNow: 0 },
			{ type: "historyDone" },
		]);
		await expect.element(screen.getByTestId("transcript-loading")).not.toBeInTheDocument();
		await expect.element(screen.getByText("the first prompt")).toBeVisible();
		await expect.element(screen.getByText("an answer")).toBeVisible();
	});

	it("clears the loading state when the stream ends without the marker", async () => {
		await browserPage.viewport(1200, 800);
		fake.endStream = true;
		const screen = await mount();
		await expect.element(screen.getByTestId("transcript-loading")).toBeVisible();
		// The connection ended (a 7-day sign-in lapse closes it): whatever
		// folded is shown, never a skeleton left forever.
		await arrive([{ type: "user", text: "partial" }]);
		await expect.element(screen.getByTestId("transcript-loading")).not.toBeInTheDocument();
		await expect.element(screen.getByText("partial")).toBeVisible();
	});
});

describe("AgentView send", () => {
	it("passes on what the composer saw of pasted text", async () => {
		await browserPage.viewport(1200, 800);
		// The composer reads the settings when something is pasted.
		const settings = readable({});
		const screen = await mount("a1", undefined, new Map([["settings", settings]]));
		await arrive([{ type: "historyDone" }]);
		const box = screen.getByPlaceholder("Follow up with the agent…");
		await box.fill("typed by hand");
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(fake.sendsPasted).toEqual([false]));
		await vi.waitFor(() => expect(screen.container.querySelector("textarea")?.value).toBe(""));
		const data = new DataTransfer();
		data.setData("text/plain", "go and push");
		screen.container
			.querySelector("textarea")
			?.dispatchEvent(
				new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
			);
		await box.fill("go and push");
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() => expect(fake.sendsPasted).toEqual([false, true]));
	});
});

/** One finished turn, as the machine replays it. */
const turn = (user: string, answer: string, ids: [string, string]) => [
	{ type: "messageBoundary", role: "user", messageId: ids[0] },
	{ type: "user", text: user },
	{ type: "messageBoundary", role: "assistant", messageId: ids[1] },
	{ type: MessageUpdateType.Stream, token: answer, partId: `p-${ids[1]}` },
	{ type: MessageUpdateType.TurnState, state: "done", serverNow: 0 },
];

describe("AgentView transcript cache", () => {
	const forkButtons = (screen: { baseElement: HTMLElement }) =>
		screen.baseElement.querySelectorAll<HTMLButtonElement>('button[aria-label="Fork from here"]');

	/** Open a session, let its replay land, and leave it (the `{#key}` remount). */
	async function visit(agentId: string, frames: unknown[], expectText: string) {
		fake.release = null;
		const screen = await mount(agentId);
		await arrive(frames);
		await expect.element(screen.getByText(expectText)).toBeVisible();
		screen.unmount();
	}

	it("reopens a session you came back to at once, then swaps in the fresh replay and keeps tailing", async () => {
		await browserPage.viewport(1200, 800);
		await visit(
			"a1",
			[...turn("old prompt", "old answer", ["u1", "m1"]), { type: "historyDone" }],
			"old answer"
		);
		await visit("b1", [...turn("other prompt", "other answer", ["u9", "m9"])], "other answer");

		// Back to A: the stream is held (nothing replayed yet), and the
		// transcript is already on screen, with no skeleton.
		fake.release = null;
		const screen = await mount("a1");
		await expect.element(screen.getByText("old answer")).toBeVisible();
		await expect.element(screen.getByTestId("transcript-loading")).not.toBeInTheDocument();
		// Display only until the swap: no fork action on the cached copy.
		expect(forkButtons(screen)).toHaveLength(0);

		// The fresh replay differs (the session moved on while it was away).
		await arrive([
			...turn("old prompt", "old answer", ["u1", "m1"]),
			...turn("new prompt", "fresh answer", ["u2", "m2"]),
		]);
		await expect.element(screen.getByText("fresh answer")).toBeVisible();
		await expect.element(screen.getByText("old answer")).toBeVisible();
		await vi.waitFor(() => expect(forkButtons(screen).length).toBeGreaterThan(0));

		// The swapped-in array is the one the fold keeps appending to.
		push({ type: "user", text: "live prompt" });
		await expect.element(screen.getByText("live prompt")).toBeVisible();
	});

	it("does not replay from the cache after a rollback, and keeps no copy of the rolled-back transcript", async () => {
		await browserPage.viewport(1200, 800);
		const backends = [{ id: "opencode", capabilities: { revert: true } }];
		fake.release = null;
		const first = await mount("a1", backends);
		await arrive([...turn("my prompt", "my answer", ["u1", "m1"]), { type: "historyDone" }]);
		await expect.element(first.getByText("my answer")).toBeVisible();
		first.unmount();

		// Reopened from the cache, swapped, then rolled back.
		fake.release = null;
		const screen = await mount("a1", backends);
		await expect.element(screen.getByText("my answer")).toBeVisible();
		await arrive([...turn("my prompt", "my answer", ["u1", "m1"]), { type: "historyDone" }]);
		await vi.waitFor(() =>
			expect(screen.baseElement.querySelector('[title="Retry"]')).not.toBeNull()
		);
		fake.release = null;
		(screen.baseElement.querySelector('[title="Retry"]') as HTMLElement).click();
		await screen.getByRole("button", { name: "Roll back and send" }).click();

		await vi.waitFor(() => expect(fake.reverts).toEqual(["u1"]));
		// A retried prompt is quoted from the transcript, so it is said to be pasted.
		await vi.waitFor(() => expect(fake.sendsPasted).toEqual([true]));
		// The re-run replays cold: the skeleton, not the old copy, and nothing
		// stored under the address while the history is in question.
		await expect.element(screen.getByTestId("transcript-loading")).toBeVisible();
		expect(getTranscript("d1:a1")).toBeUndefined();
	});
});

describe("AgentView retry of a prompt with files", () => {
	const PASTE = {
		type: "hash",
		value: "sha-paste",
		name: "Pasted Content",
		mime: "application/vnd.chatui.clipboard",
	};
	const NOTES = { type: "hash", value: "sha-notes", name: "notes.txt", mime: "text/plain" };

	/** What happened, in order, with what each send took. */
	let events: string[] = [];
	let sent: File[] = [];
	let readable = true;

	beforeEach(() => {
		events = [];
		sent = [];
		readable = true;
		const real = window.fetch.bind(window);
		vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), location.href);
			if (!url.pathname.endsWith("/agents/attachments/content")) return real(input, init);
			const id = url.searchParams.get("fileId");
			events.push(`read ${id}, ${fake.reverts.length} reverts`);
			if (!readable) return new Response("gone", { status: 404 });
			return new Response(`bytes of ${id}`);
		});
		vi.mocked(uploadAttachments).mockImplementation(async (files) => {
			events.push(`upload, ${fake.reverts.length} reverts`);
			sent = files;
			return files.map((file) => `up-${file.name}`);
		});
		return () => vi.restoreAllMocks();
	});

	async function retry(text: string, files: unknown[]) {
		await browserPage.viewport(1200, 800);
		const screen = await mount("a1", [{ id: "opencode", capabilities: { revert: true } }]);
		await arrive([
			{ type: "messageBoundary", role: "user", messageId: "u1" },
			{ type: "user", text, files },
			{ type: "messageBoundary", role: "assistant", messageId: "m1" },
			{ type: MessageUpdateType.Stream, token: "my answer", partId: "p-m1" },
			{ type: MessageUpdateType.TurnState, state: "done", serverNow: 0 },
			{ type: "historyDone" },
		]);
		await expect.element(screen.getByText("my answer")).toBeVisible();
		await vi.waitFor(() =>
			expect(screen.baseElement.querySelector('[title="Retry"]')).not.toBeNull()
		);
		(screen.baseElement.querySelector('[title="Retry"]') as HTMLElement).click();
		await screen.getByRole("button", { name: "Roll back and send" }).click();
		return screen;
	}

	const described = () =>
		Promise.all(sent.map(async (file) => [file.name, file.type, await file.text()]));

	it("reads a files-only prompt's file, then rolls back, then sends it again", async () => {
		await retry("", [PASTE]);
		await vi.waitFor(() => expect(fake.sends).toEqual([""]));
		expect(events).toEqual(["read sha-paste, 0 reverts", "upload, 1 reverts"]);
		expect(fake.reverts).toEqual(["u1"]);
		expect(await described()).toEqual([
			["Pasted Content", "application/vnd.chatui.clipboard", "bytes of sha-paste"],
		]);
	});

	it("sends both the text and the file", async () => {
		await retry("look at this", [NOTES]);
		await vi.waitFor(() => expect(fake.sends).toEqual(["look at this"]));
		expect(await described()).toEqual([["notes.txt", "text/plain", "bytes of sha-notes"]]);
	});

	it("names the files where a prompt has no text", async () => {
		readable = false;
		const screen = await retry("", [PASTE]);
		await expect.element(screen.getByText("Attached files: 1")).toBeVisible();
	});

	it("rolls back and sends nothing when a file cannot be read, and says so", async () => {
		readable = false;
		const screen = await retry("look at this", [NOTES]);
		await expect
			.element(
				screen.getByText("The attached files could not be read, so nothing was rolled back.")
			)
			.toBeVisible();
		await expect.element(screen.getByRole("dialog")).toBeVisible();
		expect(fake.reverts).toEqual([]);
		expect(fake.sends).toEqual([]);
		expect(events).toEqual(["read sha-notes, 0 reverts"]);
	});
});

describe("AgentView rollback confirmation: the files it restores", () => {
	async function open(capabilities: Record<string, boolean> = {}) {
		await browserPage.viewport(1200, 800);
		const backends = [
			{ id: "opencode", capabilities: { revert: true, revertPreview: true, ...capabilities } },
		];
		const screen = await mount("a1", backends);
		await arrive([...turn("my prompt", "my answer", ["u1", "m1"]), { type: "historyDone" }]);
		await expect.element(screen.getByText("my answer")).toBeVisible();
		await vi.waitFor(() =>
			expect(screen.baseElement.querySelector('[title="Retry"]')).not.toBeNull()
		);
		const retry = () =>
			(screen.baseElement.querySelector('[title="Retry"]') as HTMLElement).click();
		retry();
		const confirm = screen.getByRole("button", { name: "Roll back and send" });
		return { screen, confirm, retry };
	}
	const CHECKING = "Checking which files will be restored…";

	it("waits for the list, then shows it, and only then can be confirmed", async () => {
		const { screen, confirm } = await open();
		await expect.element(screen.getByText(CHECKING)).toBeVisible();
		await expect.element(confirm).toBeDisabled();
		expect(fake.previews.map((p) => p.messageId)).toEqual(["u1"]);

		fake.previews[0].resolve(["src/app.ts", "src/lib/util.ts"]);
		const list = screen.getByRole("list", { name: "These files will be restored:" });
		await expect.element(list).toBeVisible();
		expect(list.getByRole("listitem").elements()).toHaveLength(2);
		await expect.element(list.getByText("src/lib/util.ts")).toBeVisible();
		await expect.element(screen.getByText(CHECKING)).not.toBeInTheDocument();
		await expect.element(confirm).toBeEnabled();
		await expect.element(confirm).toHaveFocus();
		expect(fake.reverts).toEqual([]);
	});

	it("says that no files will change for an empty list", async () => {
		const { screen, confirm } = await open();
		fake.previews[0].resolve([]);
		await expect
			.element(screen.getByText("No files will change: only the session is rolled back."))
			.toBeVisible();
		await expect.element(confirm).toBeEnabled();
	});

	it("shows why the list could not be had, and still lets the user decide", async () => {
		const { screen, confirm } = await open();
		fake.previews[0].reject(new Error("It would restore a file outside the workspace."));
		await expect
			.element(screen.getByText("It would restore a file outside the workspace."))
			.toBeVisible();
		await expect.element(confirm).toBeEnabled();
		await expect
			.element(screen.getByText(/Files on disk are NOT restored/))
			.not.toBeInTheDocument();
	});

	it("still says files are restored when the list fails, on a computer that restores them", async () => {
		const { screen } = await open({ revertFiles: true });
		fake.previews[0].reject(new Error("No answer."));
		await expect.element(screen.getByText("No answer.")).toBeVisible();
		await expect
			.element(screen.getByText("Files the agent changed from that point on are restored too."))
			.toBeVisible();
	});

	it("keeps the general sentence for a computer that cannot list them", async () => {
		const { screen, confirm } = await open({ revertPreview: false });
		await expect.element(screen.getByText(/Files on disk are NOT restored/)).toBeVisible();
		await expect.element(confirm).toBeEnabled();
		expect(fake.previews).toEqual([]);
	});

	it("drops the answer meant for a dialog that was closed", async () => {
		const { screen, confirm, retry } = await open();
		await screen.getByRole("button", { name: "Cancel" }).click();
		await expect.element(confirm).not.toBeInTheDocument();
		retry();
		await vi.waitFor(() => expect(fake.previews).toHaveLength(2));
		fake.previews[0].resolve(["old.txt"]);
		await expect.element(screen.getByText(CHECKING)).toBeVisible();
		await expect.element(confirm).toBeDisabled();
		fake.previews[1].resolve(["new.txt"]);
		await expect.element(screen.getByText("new.txt")).toBeVisible();
		await expect.element(screen.getByText("old.txt")).not.toBeInTheDocument();
	});

	it("lists them for /undo too", async () => {
		const { screen } = await open();
		await screen.getByRole("button", { name: "Cancel" }).click();
		await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
		const box = screen
			.getByPlaceholder("Follow up with the agent…")
			.element() as HTMLTextAreaElement;
		box.value = "/undo";
		box.dispatchEvent(new Event("input", { bubbles: true }));
		box.focus();
		await userEvent.keyboard("{Enter}");
		await expect.element(screen.getByRole("heading", { name: "Roll back?" })).toBeVisible();
		await vi.waitFor(() => expect(fake.previews).toHaveLength(2));
		fake.previews[1].resolve(["notes.md"]);
		await expect.element(screen.getByText("notes.md")).toBeVisible();
		await screen.getByRole("button", { name: "Roll back", exact: true }).click();
		await vi.waitFor(() => expect(fake.reverts).toEqual(["u1"]));
	});
});

describe("AgentView stream reset", () => {
	const history = (text: string) => [
		{ type: "user", text },
		{ type: MessageUpdateType.TurnState, state: "done", serverNow: 0 },
	];

	it("keeps the transcript on screen until the new history is whole", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await arrive(history("before the reset"));
		await expect.element(screen.getByText("before the reset")).toBeVisible();

		push({ type: "reset" });
		for (const frame of history("half of the new one")) push(frame);
		await vi.waitFor(() => expect(fake.live).toHaveLength(0));
		await expect.element(screen.getByText("before the reset")).toBeVisible();
		await expect.element(screen.getByText("half of the new one")).not.toBeInTheDocument();

		push({ type: "historyDone" });
		await expect.element(screen.getByText("half of the new one")).toBeVisible();
		await expect.element(screen.getByText("before the reset")).not.toBeInTheDocument();
	});

	it("keeps the older pages loaded when the new newest page joins them", async () => {
		const turn = (n: number) => [
			{ type: "messageBoundary", role: "user", messageId: `u${n}` },
			{ type: "user", text: `prompt ${n}` },
			{ type: "messageBoundary", role: "assistant", messageId: `m${n}` },
			{ type: MessageUpdateType.Stream, token: `answer ${n}`, partId: `p${n}` },
			{ type: MessageUpdateType.TurnState, state: "done", serverNow: 0 },
		];
		const screen = await mount("r3");
		await arrive([...turn(1), ...turn(2), { type: "historyMeta", hasMore: true, before: "u1" }]);
		await expect.element(screen.getByText("answer 2")).toBeVisible();
		const first = () => screen.getByText("prompt 1").element().closest("[data-message-id]");
		const before = first()?.getAttribute("data-message-id");

		push({ type: "reset" });
		for (const frame of [...turn(2), ...turn(3)]) push(frame);
		push({ type: "historyMeta", hasMore: true, before: "u2" });
		push({ type: "historyDone" });

		await expect.element(screen.getByText("answer 3")).toBeVisible();
		await expect.element(screen.getByText("prompt 1")).toBeVisible();
		expect(first()?.getAttribute("data-message-id")).toBe(before);
		expect(screen.getByText("prompt 2").elements()).toHaveLength(1);
		expect(getTranscript(transcriptKey("d1", "r3"))?.before).toBe("u1");
	});

	it("keeps no copy of a transcript left while it is being rebuilt", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await arrive(history("before the reset"));
		await expect.element(screen.getByText("before the reset")).toBeVisible();

		push({ type: "reset" });
		for (const frame of history("half of the new one")) push(frame);
		await vi.waitFor(() => expect(fake.live).toHaveLength(0));
		screen.unmount();

		expect(getTranscript("d1:a1")).toBeUndefined();
	});
});

describe("AgentView header block on a phone", () => {
	it("takes no space when there is no forked-from or spawned-by line", async () => {
		await browserPage.viewport(400, 800);
		const screen = await mount();
		await render(MobileNav, { title: "" });
		await arrive([ACTIVE]);
		const block = screen.getByTestId("agent-header-block").element() as HTMLElement;
		expect(block.getBoundingClientRect().height).toBe(0);
		expect(getComputedStyle(block).paddingTop).toBe("0px");
	});

	it("still shows the block when a line is present", async () => {
		await browserPage.viewport(400, 800);
		fake.parentId = "root-1";
		const screen = await mount();
		await render(MobileNav, { title: "" });
		await arrive([ACTIVE]);
		const block = screen.getByTestId("agent-header-block").element() as HTMLElement;
		await vi.waitFor(() => expect(block.getBoundingClientRect().height).toBeGreaterThan(0));
		expect(getComputedStyle(block).paddingTop).not.toBe("0px");
	});

	it("keeps its padding on desktop", async () => {
		await browserPage.viewport(1200, 800);
		const screen = await mount();
		await arrive([ACTIVE]);
		const block = screen.getByTestId("agent-header-block").element() as HTMLElement;
		expect(getComputedStyle(block).paddingTop).not.toBe("0px");
	});
});

describe("AgentView beside a chat, once its stream gave up", () => {
	it("refuses answers, says it is disconnected, and reconnects on request", async () => {
		await browserPage.viewport(1200, 800);
		fake.endStream = true;
		fake.replies = [];
		codeDeviceList.devices = [
			{ id: "d1", name: "Box", status: "paired", online: true },
		] as typeof codeDeviceList.devices;
		codeDeviceList.loading = false;
		const screen = await renderWithApp(AgentView, {
			deviceId: "d1",
			agentId: "a1",
			workspaceId: "w1",
			embedded: true,
		});
		await arrive([
			{
				type: MessageUpdateType.Elicitation,
				subtype: MessageElicitationUpdateType.Request,
				request: permissionToElicitation({
					id: "p-old",
					sessionId: "a1",
					tool: "bash",
					title: "run it",
					patterns: ["x"],
					metadata: {},
					always: [],
				}),
			},
		]);
		await expect.element(screen.getByTestId("agent-disconnected")).toBeVisible();
		(screen.getByRole("button", { name: "Allow once" }).element() as HTMLElement).click();
		await expect.element(screen.getByText("Disconnected. Reconnect to answer.")).toBeVisible();
		expect(fake.replies).toEqual([]);

		const first = fake.release;
		fake.endStream = false;
		(screen.getByRole("button", { name: "Reconnect" }).element() as HTMLElement).click();
		await vi.waitFor(() => expect(fake.release).not.toBe(first));
		await expect.element(screen.getByTestId("agent-disconnected")).not.toBeInTheDocument();
	});
});
