/**
 * The hook (ADR 0144): calls to the managed `cerea-playwright` server pass Cerea's gate. An
 * allowed read opens no approval card, a commit opens the browser's card, a refusal is a tool
 * error that does not stop the turn, and the gate's own fact reads never reach the transcript.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { parseToolArguments } from "./toolArgs";
import type { NormalizedToolCall } from "./toolInvocation";
import type { ApprovalOutcome } from "#lib/server/browser/approvals.ts";

const mcpMock = vi.hoisted(() => ({ callMcpTool: vi.fn() }));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	callMcpTool: mcpMock.callMcpTool,
	getMcpToolTimeoutMs: () => 1_000,
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: vi.fn(async () => ({})) }));
vi.mock("#lib/server/mcp/apps/snapshot.ts", () => ({
	appSnapshotFor: vi.fn(async () => undefined),
}));
vi.mock("../../logger", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const approverMock = vi.hoisted(() => ({
	asks: [] as unknown[],
	answer: { verdict: "approved", id: "a1" } as unknown,
	created: vi.fn(),
}));
vi.mock("#lib/server/browser/approvals.ts", () => ({
	createElicitationApprover: (options: unknown) => {
		approverMock.created(options);
		return async (ask: unknown) => {
			approverMock.asks.push(ask);
			return approverMock.answer;
		};
	},
}));

const machineMock = vi.hoisted(() => ({
	stage: vi.fn(),
	unstage: vi.fn(),
	capable: true,
}));
vi.mock("#lib/server/code/machines.ts", () => ({
	MachineLink: class {
		browserStage = machineMock.stage;
		browserUnstage = machineMock.unstage;
	},
	deviceMachineCapabilities: () => ({ browserStage: machineMock.capable }),
}));
const fileMock = vi.hoisted(() => ({ resolveConversationFile: vi.fn() }));
vi.mock("./fileReferences", async (importOriginal) => ({
	...(await importOriginal<typeof import("./fileReferences")>()),
	resolveConversationFile: fileMock.resolveConversationFile,
}));

const { executeToolCalls } = await import("./toolInvocation");
const { resetPlaywrightStates, playwrightStateFor, playwrightKey } =
	await import("#lib/server/browser/playwrightGate.ts");
const { createBrowserLeaseScope } = await import("#lib/server/browser/playwrightLease.ts");
const { memoryLeaseStore } = await import("#lib/server/browser/lease.ts");

const DEVICE = "0123456789abcdef01234567";
const USER = "76543210fedcba9876543210";
// A local connector goes by "<server> · on <machine>" (localDisplayName), "Browser" for this one:
// the gate has to find it by its machine:// url, not by the name it has in a manifest (found by the
// real-galopin e2e, where the generic approval card opened and the gate never ran).
const SERVER_NAME = "Browser · on e2e-box";
const SERVERS = [{ name: SERVER_NAME, url: `machine://${DEVICE}/cerea-playwright?user=${USER}` }];
const SERVER_URL = SERVERS[0].url;
const MAPPING = Object.fromEntries(
	[
		"browser_snapshot",
		"browser_click",
		"browser_evaluate",
		"browser_take_screenshot",
		"browser_file_upload",
	].map((tool) => [tool, { fnName: tool, server: SERVER_NAME, tool }])
);

const SNAPSHOT_TEXT = [
	"### Page",
	"- Page URL: https://shop.example.com/cart",
	"### Snapshot",
	"```yaml",
	'- button "Save" [ref=e5]',
	'- button "⌄" [ref=e6]',
	"```",
].join("\n");

const toPrimitive = (v: unknown) =>
	typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : undefined;

const call = (
	name: string,
	args: Record<string, unknown> = {},
	id = `c-${name}`
): NormalizedToolCall => ({
	id,
	name,
	arguments: JSON.stringify(args),
});

async function drain(
	calls: NormalizedToolCall[],
	conversationId = new ObjectId(),
	run?: { browserLeases: ReturnType<typeof createBrowserLeaseScope>; servers?: typeof SERVERS }
) {
	const events = [];
	for await (const event of executeToolCalls({
		calls,
		mapping: MAPPING,
		servers: run?.servers ?? SERVERS,
		...(run ? { browserLeases: run.browserLeases } : {}),
		parseArgs: parseToolArguments,
		toPrimitive,
		processToolOutput: (text) => ({ annotated: text, sources: [] }),
		elicitation: { conversationId },
		toolApproval: { policy: "manual", approvedTools: new Set(), webFetchAllowedUrls: new Set() },
	})) {
		events.push(event);
	}
	return events;
}

const summary = (events: Awaited<ReturnType<typeof drain>>) => {
	const done = events.find((e) => e.type === "complete");
	if (done?.type !== "complete") throw new Error("no completion");
	return done.summary;
};
const toolUpdates = (events: Awaited<ReturnType<typeof drain>>) =>
	events.flatMap((e) =>
		e.type === "update" && e.update.type === MessageUpdateType.Tool ? [e.update] : []
	);
const dispatched = () =>
	mcpMock.callMcpTool.mock.calls.map((c) => ({
		tool: c[1] as string,
		args: c[2] as Record<string, unknown>,
	}));

/** Playwright MCP's side: a page with a Save button and a chevron; the page's facts for any target. */
function serve(facts: Record<string, unknown> = { tag: "button" }) {
	mcpMock.callMcpTool.mockImplementation(async (_server: unknown, tool: string) => {
		if (tool === "browser_snapshot") return { text: SNAPSHOT_TEXT, isError: false };
		if (tool === "browser_evaluate") {
			return { text: `### Result\n\`\`\`json\n${JSON.stringify(facts)}\n\`\`\``, isError: false };
		}
		if (tool === "browser_take_screenshot") {
			return {
				text: "",
				isError: false,
				content: [{ type: "image", data: "AAAA", mimeType: "image/jpeg" }],
			};
		}
		return { text: `### Result\nDone ${tool}\n${SNAPSHOT_TEXT}`, isError: false };
	});
}

beforeEach(() => {
	resetPlaywrightStates();
	mcpMock.callMcpTool.mockReset();
	approverMock.asks.length = 0;
	approverMock.answer = { verdict: "approved", id: "a1" } as ApprovalOutcome;
	approverMock.created.mockClear();
	machineMock.stage.mockReset();
	machineMock.unstage.mockReset();
	machineMock.capable = true;
	fileMock.resolveConversationFile.mockReset();
});

describe("the Playwright gate at the approval hook", () => {
	it("runs a snapshot with no card of any kind, and parks nothing", async () => {
		serve();
		const events = await drain([call("browser_snapshot")]);
		expect(approverMock.asks).toHaveLength(0);
		expect(summary(events).awaitingInput).toBeUndefined();
		expect(dispatched().map((d) => d.tool)).toEqual(["browser_snapshot"]);
		const elicitations = events.filter(
			(e) => e.type === "update" && e.update.type === MessageUpdateType.Elicitation
		);
		expect(elicitations).toHaveLength(0);
		expect(summary(events).toolMessages[0]).toMatchObject({ role: "tool" });
	});

	it("opens the browser's card for a Save click, with the page's own facts and a screenshot, then runs it", async () => {
		serve();
		const conversationId = new ObjectId();
		await drain([call("browser_snapshot")], conversationId);
		const events = await drain(
			[call("browser_click", { target: "e5", element: "Save" })],
			conversationId
		);
		expect(approverMock.asks).toHaveLength(1);
		expect(approverMock.asks[0]).toMatchObject({
			reason: "verb",
			sentence: 'Click "Save" on shop.example.com',
			screenshot: { mime: "image/jpeg" },
		});
		expect(dispatched().map((d) => d.tool)).toEqual([
			"browser_snapshot",
			"browser_evaluate", // the gate's own facts
			"browser_take_screenshot", // the card's picture
			"browser_evaluate", // the facts again after the answer: what was approved is what runs
			"browser_click", // the model's call, after the answer
		]);
		expect(summary(events).awaitingInput).toBeUndefined();
		expect(summary(events).toolRuns.map((r) => r.name)).toEqual(["browser_click"]);
	});

	it("the gate's own calls never reach the transcript", async () => {
		serve();
		const conversationId = new ObjectId();
		await drain([call("browser_snapshot")], conversationId);
		const events = await drain([call("browser_click", { target: "e5" })], conversationId);
		const names = toolUpdates(events)
			.filter((u) => u.subtype === MessageToolUpdateType.Call)
			.map((u) => (u as { call: { name: string } }).call.name);
		expect(names).toEqual(["browser_click"]);
		expect(summary(events).toolMessages).toHaveLength(1);
	});

	it("does not ask about a chevron", async () => {
		serve();
		const conversationId = new ObjectId();
		await drain([call("browser_snapshot")], conversationId);
		await drain([call("browser_click", { target: "e6" })], conversationId);
		expect(approverMock.asks).toHaveLength(0);
		expect(dispatched().at(-1)?.tool).toBe("browser_click");
	});

	it("a take-over during the gate's fact read is the click's tool error: no card, nothing dispatched", async () => {
		const TAKEN =
			"### Error\nThe user has taken over the browser and is using it themselves. Do nothing until they hand it back.";
		serve();
		const conversationId = new ObjectId();
		await drain([call("browser_snapshot")], conversationId);
		mcpMock.callMcpTool.mockImplementation(async (_s: unknown, tool: string) =>
			tool === "browser_evaluate" ? { text: TAKEN, isError: true } : { text: "", isError: false }
		);
		const events = await drain(
			[call("browser_click", { element: "month input", target: "#timesheetMonth" })],
			conversationId
		);
		expect(approverMock.asks).toHaveLength(0);
		expect(dispatched().some((d) => d.tool === "browser_click")).toBe(false);
		const errors = toolUpdates(events).filter((u) => u.subtype === MessageToolUpdateType.Error);
		expect(errors).toHaveLength(1);
		expect((errors[0] as { message: string }).message).toContain("taken over the browser");
	});

	it("a denial is a tool error the model reads; the click is never dispatched, the turn goes on, and the blocker is not told", async () => {
		serve();
		approverMock.answer = { verdict: "denied" };
		const conversationId = new ObjectId();
		await drain([call("browser_snapshot")], conversationId);
		const events = await drain([call("browser_click", { target: "e5" })], conversationId);
		expect(dispatched().some((d) => d.tool === "browser_click")).toBe(false);
		const errors = toolUpdates(events).filter((u) => u.subtype === MessageToolUpdateType.Error);
		expect(errors).toHaveLength(1);
		expect((errors[0] as { message: string }).message).toContain("REFUSED (the user refused it)");
		const msg = summary(events).toolMessages[0] as { content: string };
		expect(msg.content).toContain("Error: REFUSED");
		expect(summary(events).awaitingInput).toBeUndefined();
	});

	it("reads an open dialog from a failed result, and forgets it when the call throws", async () => {
		serve();
		const base = mcpMock.callMcpTool.getMockImplementation();
		let fail: "result" | "throw" = "result";
		mcpMock.callMcpTool.mockImplementation(async (s: unknown, tool: string, args: unknown) => {
			if (tool !== "browser_click") return base?.(s, tool, args);
			if (fail === "throw") throw new Error("timed out");
			return {
				text: '### Error\nblocked\n### Modal state\n- ["confirm" dialog with message "Sure?"]: can be handled by browser_handle_dialog',
				isError: true,
			};
		});
		const conversationId = new ObjectId();
		const state = () =>
			playwrightStateFor(
				playwrightKey({
					serverCfg: { name: SERVER_NAME, url: SERVER_URL },
					conversationId: conversationId.toString(),
				})
			);
		await drain([call("browser_snapshot")], conversationId);
		await drain([call("browser_click", { target: "e6" })], conversationId);
		expect(state().dialog?.message).toBe("Sure?");
		fail = "throw";
		await drain([call("browser_click", { target: "e6" })], conversationId);
		expect(state().dialog).toBeUndefined();
	});

	it("'Allow again in this task' holds for the run and its computer only", async () => {
		const items = SNAPSHOT_TEXT.replace("/cart", "/items");
		serve({ tag: "button", pageUrl: "https://shop.example.com/items", top: true });
		const base = mcpMock.callMcpTool.getMockImplementation();
		mcpMock.callMcpTool.mockImplementation(async (s: unknown, tool: string, args: unknown) =>
			tool === "browser_snapshot" || tool === "browser_click"
				? { text: items, isError: false }
				: base?.(s, tool, args)
		);
		approverMock.answer = { verdict: "approved", id: "a1", scope: "task" };
		const store = memoryLeaseStore();
		const newRun = () => createBrowserLeaseScope({ store, nameOf: async () => "e2e-box" });
		const conversationId = new ObjectId();
		const run = { browserLeases: newRun() };
		const save = () => call("browser_click", { target: "e5" });
		await drain([call("browser_snapshot")], conversationId, run);
		await drain([save()], conversationId, run);
		expect(approverMock.asks[0]).toMatchObject({ reason: "verb", taskScope: true });
		await drain([save()], conversationId, run);
		expect(approverMock.asks).toHaveLength(1);
		expect(dispatched().filter((d) => d.tool === "browser_click")).toHaveLength(2);
		// Another computer in the same run asks again.
		const elsewhere = {
			...run,
			servers: [
				{
					name: SERVER_NAME,
					url: `machine://${DEVICE.replace(/7$/, "8")}/cerea-playwright?user=${USER}`,
				},
			],
		};
		await drain([call("browser_snapshot")], conversationId, elsewhere);
		await drain([save()], conversationId, elsewhere);
		expect(approverMock.asks).toHaveLength(2);
		// And so does the next run.
		await run.browserLeases.releaseAll();
		const next = { browserLeases: newRun() };
		await drain([save()], conversationId, next);
		expect(approverMock.asks).toHaveLength(3);
	});

	it("an element that cannot be read, never approved before, asks; a denial is a tool error and the turn goes on", async () => {
		serve();
		approverMock.answer = { verdict: "denied" };
		mcpMock.callMcpTool.mockImplementation(async (_s: unknown, tool: string) =>
			tool === "browser_evaluate"
				? { text: "### Error\nnot found", isError: true }
				: { text: "", isError: false }
		);
		const events = await drain([call("browser_click", { target: "#mystery" })]);
		expect(approverMock.asks).toHaveLength(1);
		expect(approverMock.asks[0]).toMatchObject({ reason: "unknown-element" });
		expect(dispatched().some((d) => d.tool === "browser_click")).toBe(false);
		const errors = toolUpdates(events).filter((u) => u.subtype === MessageToolUpdateType.Error);
		expect(errors).toHaveLength(1);
		expect((summary(events).toolMessages[0] as { content: string }).content).toContain(
			"Error: REFUSED"
		);
		expect(summary(events).awaitingInput).toBeUndefined();
	});

	it("the model's own script asks, offering the site allowance", async () => {
		serve();
		const conversationId = new ObjectId();
		await drain([call("browser_snapshot")], conversationId);
		await drain([call("browser_evaluate", { function: "() => 1" })], conversationId);
		expect(approverMock.asks[0]).toMatchObject({ reason: "script", siteScope: true });
	});

	it("serves a batch in call order, one at a time", async () => {
		serve();
		const conversationId = new ObjectId();
		const order: string[] = [];
		mcpMock.callMcpTool.mockImplementation(
			async (_s: unknown, tool: string, args: Record<string, unknown>) => {
				order.push(`${tool}:${String(args.target ?? "")}:in`);
				await new Promise((r) => setTimeout(r, tool === "browser_snapshot" ? 15 : 1));
				order.push(`${tool}:${String(args.target ?? "")}:out`);
				return { text: SNAPSHOT_TEXT, isError: false };
			}
		);
		await drain(
			[call("browser_snapshot", {}, "1"), call("browser_click", { target: "e6" }, "2")],
			conversationId
		);
		expect(order.slice(0, 2)).toEqual(["browser_snapshot::in", "browser_snapshot::out"]);
	});

	it("an unattended run refuses a commit and never opens a card", async () => {
		serve();
		const events = [];
		const conversationId = new ObjectId();
		await drain([call("browser_snapshot")], conversationId);
		for await (const event of executeToolCalls({
			calls: [call("browser_click", { target: "e5" })],
			mapping: MAPPING,
			servers: SERVERS,
			parseArgs: parseToolArguments,
			toPrimitive,
			processToolOutput: (text) => ({ annotated: text, sources: [] }),
			elicitation: { conversationId },
			toolApproval: {
				policy: "manual",
				approvedTools: new Set(),
				webFetchAllowedUrls: new Set(),
				unattended: true,
			},
		})) {
			events.push(event);
		}
		expect(approverMock.asks).toHaveLength(0);
		expect(dispatched().some((d) => d.tool === "browser_click")).toBe(false);
		expect((summary(events).toolMessages[0] as { content: string }).content).toContain(
			"nobody is here"
		);
	});

	it("keeps each conversation's page memory apart", async () => {
		serve();
		const a = new ObjectId();
		await drain([call("browser_snapshot")], a);
		// Another conversation never saw the snapshot: the name "Save" is not in its cache, so only
		// the page's facts decide, and they name nothing.
		await drain([call("browser_click", { target: "e5" })], new ObjectId());
		expect(approverMock.asks).toHaveLength(0);
	});

	describe("a conversation file into a page (staging)", () => {
		const REPORT = Buffer.from("%PDF-report");
		const staged = (id: string, name: string) =>
			`/state/browser/playwright-out/stage/${id}/${name}`;

		function arrange() {
			serve();
			fileMock.resolveConversationFile.mockResolvedValue({
				ok: true,
				name: "report.pdf",
				bytes: REPORT,
				sha256: "c".repeat(64),
				note: "/mnt/data/report.pdf",
			});
			machineMock.stage.mockImplementation(
				async (a: { id: string; name: string; size: number }) => ({
					received: a.size,
					complete: true,
					path: staged(a.id, a.name),
				})
			);
			machineMock.unstage.mockResolvedValue({ removed: true });
		}

		it("asks, stages after the yes, dispatches the staged path, then removes it; the call keeps the reference", async () => {
			arrange();
			const events = await drain([
				call("browser_snapshot", {}, "c1"),
				call("browser_file_upload", { paths: [{ $file: "report.pdf" }] }, "c2"),
			]);
			expect(approverMock.asks).toHaveLength(1);
			expect(approverMock.asks[0]).toMatchObject({ reason: "upload" });
			expect(machineMock.stage).toHaveBeenCalledTimes(1);
			const upload = dispatched().find((d) => d.tool === "browser_file_upload");
			const id = machineMock.stage.mock.calls[0][0].id as string;
			expect(upload?.args).toEqual({ paths: [staged(id, "report.pdf")] });
			expect(machineMock.unstage).toHaveBeenCalledWith({ id });
			// the bytes are in the stage call only, never in what the page of the card or call keeps
			expect(JSON.stringify(toolUpdates(events))).not.toContain("%PDF");
			expect(summary(events)).toBeDefined();
		});

		it("a refused card stages nothing and dispatches nothing", async () => {
			arrange();
			approverMock.answer = { verdict: "denied", id: "a1" } as ApprovalOutcome;
			await drain([call("browser_file_upload", { paths: [{ $file: "report.pdf" }] })]);
			expect(machineMock.stage).not.toHaveBeenCalled();
			expect(dispatched().map((d) => d.tool)).not.toContain("browser_file_upload");
		});

		it("an older galopin cannot stage: nothing is staged or sent", async () => {
			arrange();
			machineMock.capable = false;
			await drain([call("browser_file_upload", { paths: [{ $file: "report.pdf" }] })]);
			expect(machineMock.stage).not.toHaveBeenCalled();
			expect(dispatched().map((d) => d.tool)).not.toContain("browser_file_upload");
		});
	});
});
