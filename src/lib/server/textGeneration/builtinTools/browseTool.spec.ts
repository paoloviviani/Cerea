import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ready } from "$lib/server/database";
import { ObjectId } from "mongodb";
import type { MessageUpdate } from "$lib/types/MessageUpdate";
import { MessageUpdateType } from "$lib/types/MessageUpdate";
import { FakeBrowserRuntime, type FakePage } from "$lib/server/browser/fakeRuntime";
import {
	answerTurn,
	callTurn,
	scriptedModel,
	type ScriptedTurn,
} from "$lib/server/browser/fakeModel";
import type { BrowserSettings } from "$lib/server/browser/settings";
import { FAKE_BROWSER_KEY } from "$lib/server/browser/fakeRuntime";
import { memoryKeptStore } from "$lib/server/browser/kept";
import { memoryLeaseStore, type LeaseStore } from "$lib/server/browser/lease";
import { memoryChoiceStore } from "$lib/server/browser/machineChoice";
import type { ComputerAsker } from "$lib/server/browser/computerAsk";
import type { NestedAgentDeps } from "./nestedAgent";

const saveBrowserDownloads = vi.hoisted(() => vi.fn());
vi.mock("$lib/server/browser/downloads", () => ({ saveBrowserDownloads }));

import {
	BROWSE_TOOL_NAME,
	createBrowseTool,
	modelFacingResult,
	modelTakesImages,
	BROWSE_TEMPERATURE,
	openAiComplete,
} from "./browseTool";
import { getEnabledBuiltinTools } from "./index";
import { SUBAGENT_BUILTIN_TOOLS } from "./delegateTool";

const pages = (): FakePage[] => [
	{
		id: "cart",
		url: "https://shop.example.com/cart",
		title: "Your cart",
		elements: [
			{ ref: "e1", role: "button", name: "Pay €120", onClick: { goto: "done" } },
			{
				ref: "e2",
				role: "link",
				name: "invoice.pdf",
				download: true,
				onClick: { download: { name: "invoice.pdf", mime: "application/pdf", content: "%PDF" } },
			},
		],
		extract: { tables: [{ headers: ["Total"], rows: [["120"]] }], lists: [] },
	},
	{ id: "done", url: "https://shop.example.com/done", title: "Done", elements: [] },
];

const settings = (over: Partial<BrowserSettings> = {}): BrowserSettings => ({
	enabled: true,
	maxFileBytes: 100 * 1024 * 1024,
	model: "",
	budgets: { maxSteps: 10, maxTokens: 100_000, maxSeconds: 300 },
	rules: { allow: [], deny: [] },
	...over,
});

const laptop = { id: "a".repeat(24), name: "Laptop" };
const desk = { id: "b".repeat(24), name: "Desk" };
const turnDeps = { completionBase: { model: "chat-model" } } as unknown as NestedAgentDeps;

function build(options: {
	script: ScriptedTurn[];
	machines?: (typeof laptop)[];
	settings?: BrowserSettings;
	approve?: "approved" | "denied";
	runtime?: FakeBrowserRuntime;
	leases?: LeaseStore;
	choice?: ReturnType<typeof memoryChoiceStore>;
	asker?: ComputerAsker;
	unattended?: boolean;
	userText?: string;
	approve2?: boolean;
	keptStore?: ReturnType<typeof memoryKeptStore>;
	chatSeesImages?: boolean;
	modelSeesImages?: (modelId: string) => Promise<boolean>;
}) {
	const runtime = options.runtime ?? new FakeBrowserRuntime(pages());
	const model = scriptedModel(options.script);
	const models: string[] = [];
	const asks: string[] = [];
	const remembered: Array<[string, string]> = [];
	const defaults: string[] = [];
	const tool = createBrowseTool({
		machines: options.machines ?? [laptop],
		settings: options.settings ?? settings(),
		ceiling: "ask",
		userId: new ObjectId(),
		unattended: options.unattended,
		latestUserText: () => options.userText ?? "",
		choiceStore:
			options.choice ??
			memoryChoiceStore({ devices: { [laptop.id]: "Laptop", [desk.id]: "Desk" } }),
		asker: options.asker,
		keptStore: options.keptStore,
		chatModelSeesImages: options.chatSeesImages,
		...(options.modelSeesImages ? { modelSeesImages: options.modelSeesImages } : {}),
		remember: async (_user, conversation, device) => {
			remembered.push([conversation, device]);
		},
		saveDefault: async (_user, device) => {
			defaults.push(device);
		},
		runtimeFor: () => runtime,
		grantKeyFor: async () => FAKE_BROWSER_KEY,
		leases: options.leases ?? memoryLeaseStore(),
		approver: async (ask) => {
			asks.push(ask.sentence);
			return options.approve === "denied"
				? { verdict: "denied" }
				: { verdict: "approved", id: "a1" };
		},
		completeFor: (_deps, modelId) => {
			models.push(modelId);
			return model.complete;
		},
	});
	tool.bind(turnDeps);
	const updates: MessageUpdate[] = [];
	const conversationId = new ObjectId();
	const ctx = {
		uuid: "call-uuid",
		conversationId,
		toolCallId: "call-1",
		elicitationSink: {
			conversationId,
			emit: (u: MessageUpdate) => void updates.push(u),
		},
	};
	return { tool, runtime, model, models, asks, updates, ctx, remembered, defaults };
}

const browseUpdates = (updates: MessageUpdate[]) =>
	updates.filter((u) => u.type === MessageUpdateType.Browse) as Extract<
		MessageUpdate,
		{ type: MessageUpdateType.Browse }
	>[];

// `machineChoice.ts` reads `collections`, which exists only once the database module's `ready` has
// settled; without waiting for it these tests passed only when the process was slow enough.
beforeAll(async () => {
	await ready;
});

beforeEach(() => saveBrowserDownloads.mockReset());

describe("browse: the chat model's tool", () => {
	it("returns the ADR's result shape as the tool result", async () => {
		const t = build({
			script: [
				callTurn("extract", {}),
				answerTurn("The cart total is €120."),
				answerTurn('{"total":120}'),
			],
		});
		const out = await t.tool.execute(
			{
				goal: "read the cart total",
				start_url: "https://shop.example.com/cart",
				output_schema: { type: "object" },
			},
			t.ctx
		);
		expect("resultText" in out).toBe(true);
		const body = JSON.parse((out as { resultText: string }).resultText);
		expect(body).toMatchObject({
			result: "The cart total is €120.",
			data: { total: 120 },
			final_url: "https://shop.example.com/cart",
		});
		// What the browser did comes from its own records, apart from the agent's report.
		expect(body.trace).toMatchObject({
			total: 1,
			failed: 0,
			omitted: 0,
			steps: [
				{
					n: 1,
					action: "navigate",
					detail: "https://shop.example.com/cart",
					ok: true,
					title: "Your cart",
					url: "https://shop.example.com/cart",
				},
			],
		});
	});

	it("says what a valid output_schema looks like when the caller's is not an object", async () => {
		const t = build({ script: [answerTurn("x")] });
		const out = await t.tool.execute({ goal: "read the cart total", output_schema: "{}" }, t.ctx);
		expect("error" in out).toBe(true);
		const message = (out as { error: string }).error;
		expect(message).toContain("must be a JSON Schema object");
		expect(message).toContain('{"type":"object","properties":');
		const array = await t.tool.execute({ goal: "read the cart total", output_schema: [] }, t.ctx);
		expect((array as { error: string }).error).toBe(message);
	});

	it("tells the chat model to check the summary against the trace", () => {
		const t = build({ script: [] });
		const description = t.tool.definition.function.description ?? "";
		expect(description).toContain("`trace`");
		expect(description).toContain("trust the trace");
	});

	it("streams a card that ends done, with the steps it took", async () => {
		const t = build({ script: [callTurn("snapshot", {}), answerTurn("looked")] });
		await t.tool.execute({ goal: "look at the cart" }, t.ctx);
		const cards = browseUpdates(t.updates);
		expect(cards.length).toBeGreaterThan(2);
		expect(cards[0]).toMatchObject({
			uuid: "call-uuid",
			status: "running",
			goal: "look at the cart",
		});
		const last = cards.at(-1);
		expect(last).toMatchObject({ status: "done", model: "chat-model" });
		expect(last?.steps.map((s) => s.action)).toContain("Look at the page");
		expect(last?.activity).toBeUndefined();
	});

	it("shows the card waiting while an approval is open, then carries on", async () => {
		const t = build({
			script: [callTurn("act", { actions: [{ type: "click", ref: "e1" }] }), answerTurn("paid")],
		});
		let waitingSeen = false;
		const emit = t.ctx.elicitationSink.emit;
		t.ctx.elicitationSink.emit = (u) => {
			emit(u);
			if (u.type === MessageUpdateType.Browse && u.status === "waiting") waitingSeen = true;
		};
		await t.tool.execute({ goal: "pay" }, t.ctx);
		// The test approver answers at once, so the card is waiting only if the loop said so.
		expect(t.asks).toEqual(['Click "Pay €120" on shop.example.com']);
		expect(waitingSeen).toBe(true);
		expect(browseUpdates(t.updates).at(-1)?.status).toBe("done");
	});

	describe("whether the browsing agent sees screenshots", () => {
		const toolNames = (t: ReturnType<typeof build>) =>
			(t.model.requests[0]?.tools ?? []).map((tool) => tool.function.name);

		it("follows the configured browsing model's own capability, not the chat's", async () => {
			const seen: string[] = [];
			const t = build({
				script: [answerTurn("done")],
				settings: settings({ model: "vision-model" }),
				chatSeesImages: false,
				modelSeesImages: async (id) => {
					seen.push(id);
					return true;
				},
			});
			const out = await t.tool.execute({ goal: "look" }, t.ctx);
			expect(seen).toEqual(["vision-model"]);
			expect(toolNames(t)).toContain("screenshot");
			expect(browseUpdates(t.updates).at(-1)?.vision).toBe(true);
			const body = JSON.parse((out as { resultText: string }).resultText);
			expect(body.page_view).toMatch(/saw screenshots/);
		});

		it("is text only, and says so, when the configured model takes no images", async () => {
			const t = build({
				script: [answerTurn("done")],
				settings: settings({ model: "text-model" }),
				chatSeesImages: true,
				modelSeesImages: async () => false,
			});
			const out = await t.tool.execute({ goal: "look" }, t.ctx);
			expect(toolNames(t)).not.toContain("screenshot");
			expect(browseUpdates(t.updates).at(-1)?.vision).toBe(false);
			const body = JSON.parse((out as { resultText: string }).resultText);
			expect(body.page_view).toMatch(/text only/);
		});

		it("needs only image input: a model with its tool images switched off still sees the page", () => {
			// The loop sends a screenshot as a user message, never inside a tool result.
			const noToolImages = { multimodal: true, toolImagesOff: true };
			expect(modelTakesImages(noToolImages)).toBe(true);
			expect(modelTakesImages({ multimodal: false })).toBe(false);
			expect(modelTakesImages(undefined)).toBe(false);
			// The chat's own image switch for this turn wins over the listing.
			expect(modelTakesImages({ multimodal: false }, true)).toBe(true);
			expect(modelTakesImages({ multimodal: true }, false)).toBe(false);
		});

		it("follows the chat's model when no browsing model is set", async () => {
			const t = build({ script: [answerTurn("done")], chatSeesImages: true });
			await t.tool.execute({ goal: "look" }, t.ctx);
			expect(toolNames(t)).toContain("screenshot");
			expect(browseUpdates(t.updates).at(-1)?.vision).toBe(true);
		});
	});

	it("tells the chat model not to retry blindly when the agent ran out of road", async () => {
		const t = build({
			script: [
				callTurn("snapshot", {}),
				callTurn("snapshot", {}),
				(req) => (req.tools ? callTurn("snapshot", {}) : answerTurn("partial")),
			],
			settings: settings({ budgets: { maxSteps: 2, maxTokens: 100_000, maxSeconds: 300 } }),
		});
		const out = await t.tool.execute({ goal: "look" }, t.ctx);
		const body = JSON.parse((out as { resultText: string }).resultText);
		expect(body.do_not_retry).toMatch(/Do not start the same task again by the same route/);
		expect(body.do_not_retry).toMatch(/ask the user/);
	});

	it("ends the card stopped, with the reason, when a budget runs out", async () => {
		const t = build({
			script: [
				callTurn("snapshot", {}),
				callTurn("snapshot", {}),
				(req) => (req.tools ? callTurn("snapshot", {}) : answerTurn("partial")),
			],
			settings: settings({ budgets: { maxSteps: 2, maxTokens: 100_000, maxSeconds: 300 } }),
		});
		const out = await t.tool.execute({ goal: "look" }, t.ctx);
		const body = JSON.parse((out as { resultText: string }).resultText);
		// The chat model reads a plain reason, never the code or the step count.
		expect(body).toMatchObject({ result: "partial" });
		expect(body.stopped).toMatch(/more steps than the browser is allowed/);
		expect(body.tell_the_user).toMatch(/plain words/);
		expect(body).not.toHaveProperty("stopped_reason");
		expect(body).not.toHaveProperty("steps");
		expect(JSON.stringify(body)).not.toMatch(/max_steps/);
		expect(browseUpdates(t.updates).at(-1)).toMatchObject({
			status: "stopped",
			stoppedReason: "max_steps",
		});
	});

	it("shows the runtime's own stop note, on the card and to the chat model, when an approval is refused", async () => {
		const runtime = new FakeBrowserRuntime(pages());
		const t = build({
			script: [callTurn("act", { actions: [{ type: "click", ref: "e1" }] }), answerTurn("never")],
			runtime,
		});
		runtime.act = async () => ({
			results: [
				{
					ok: false,
					refused: "approval_required",
					error:
						"This computer's browser has no approval key yet; Cerea hands it over the first time the browser is used; if this keeps happening, restart galopin.",
				} as never,
			],
			url: "https://shop.example.com/cart",
			title: "Your cart",
		});
		const out = await t.tool.execute({ goal: "pay" }, t.ctx);
		const body = JSON.parse((out as { resultText: string }).resultText);
		expect(body.stop_note).toBe(
			"This computer's browser has no approval key yet; Cerea hands it over the first time the browser is used; if this keeps happening, restart galopin."
		);
		expect(body.stopped).toMatch(/approval could not be applied/);
		expect(body).not.toHaveProperty("stopped_reason");
		expect(browseUpdates(t.updates).at(-1)).toMatchObject({
			status: "stopped",
			stoppedReason: "approval_refused",
			stopNote:
				"This computer's browser has no approval key yet; Cerea hands it over the first time the browser is used; if this keeps happening, restart galopin.",
		});
	});

	it("runs on the browser model when one is set, else the chat's", async () => {
		const own = build({
			script: [answerTurn("ok")],
			settings: settings({ model: "browser-model" }),
		});
		await own.tool.execute({ goal: "look" }, own.ctx);
		expect(own.models).toEqual(["browser-model"]);
		expect(browseUpdates(own.updates).at(-1)?.model).toBe("browser-model");

		const fallback = build({ script: [answerTurn("ok")] });
		await fallback.tool.execute({ goal: "look" }, fallback.ctx);
		expect(fallback.models).toEqual(["chat-model"]);
	});

	it("keeps downloads in the conversation through the store", async () => {
		saveBrowserDownloads.mockResolvedValue([
			{
				name: "invoice.pdf",
				size: 4,
				saved: true,
				note: "[file saved to this conversation: invoice.pdf]",
			},
		]);
		const t = build({
			script: [
				callTurn("act", { actions: [{ type: "click", ref: "e2" }] }),
				callTurn("download", {}),
				answerTurn("got it"),
			],
		});
		const conversationId = new ObjectId();
		const out = await t.tool.execute(
			{ goal: "get the invoice" },
			{ ...t.ctx, conversationId, messageId: "m1" }
		);
		// The listing has no bytes (ADR 0133): an id and a sha256, and the way to pull the file; the
		// deployment's limit goes along to the store.
		expect(saveBrowserDownloads).toHaveBeenCalledWith(
			[
				expect.objectContaining({
					name: "invoice.pdf",
					id: expect.any(String),
					sha256: expect.any(String),
				}),
			],
			expect.objectContaining({
				conversationId,
				emitFile: expect.any(Function),
				maxBytes: 100 * 1024 * 1024,
			}),
			expect.any(Function)
		);
		expect(JSON.parse((out as { resultText: string }).resultText).files[0]).toMatchObject({
			name: "invoice.pdf",
			saved: true,
		});
	});

	it("names a refusal in the result so the chat model does not try another way", async () => {
		const t = build({
			script: [
				callTurn("act", { actions: [{ type: "click", ref: "e1" }] }),
				answerTurn("The user did not allow the payment."),
			],
			approve: "denied",
		});
		const out = await t.tool.execute({ goal: "pay" }, t.ctx);
		expect(JSON.parse((out as { resultText: string }).resultText).result).toContain(
			"did not allow"
		);
		expect(t.runtime.performed).toEqual([]);
	});
});

describe("browse: arguments and machines", () => {
	it("needs a goal", async () => {
		const t = build({ script: [answerTurn("x")] });
		expect(await t.tool.execute({}, t.ctx)).toEqual({
			error: expect.stringContaining("needs a `goal`"),
		});
		expect(await t.tool.execute({ goal: "x".repeat(5000) }, t.ctx)).toEqual({
			error: expect.stringContaining("too long"),
		});
	});

	it("accepts only an http or https start URL", async () => {
		const t = build({ script: [answerTurn("x")] });
		expect(
			await t.tool.execute({ goal: "open it", start_url: "file:///etc/passwd" }, t.ctx)
		).toEqual({ error: expect.stringContaining("http or https") });
		expect(
			await t.tool.execute({ goal: "open it", start_url: "javascript:alert(1)" }, t.ctx)
		).toEqual({ error: expect.stringContaining("http or https") });
	});

	it("rejects an output schema that is not an object", async () => {
		const t = build({ script: [answerTurn("x")] });
		expect(await t.tool.execute({ goal: "list them", output_schema: "string" }, t.ctx)).toEqual({
			error: expect.stringContaining("JSON Schema object"),
		});
	});

	it("honours the machine hint only when it names a ready computer, else asks; it never picks", async () => {
		const asked: string[][] = [];
		const asker: ComputerAsker = async (options) => {
			asked.push(options.map((o) => o.name));
			return { verdict: "chosen", machine: options[1], remember: false };
		};
		const t = build({ script: [answerTurn("x")], machines: [laptop, desk], asker });
		// A name that is not one of the ready computers is no pick: the user is asked.
		await t.tool.execute({ goal: "look", machine: "Phone" }, t.ctx);
		expect(asked).toEqual([["Laptop", "Desk"]]);
		// An exact name (any case) is honoured with no question, when the user's message names it.
		const t2 = build({
			script: [answerTurn("x")],
			machines: [laptop, desk],
			asker,
			userText: "look at the news on my Desk",
		});
		expect("resultText" in (await t2.tool.execute({ goal: "look", machine: "desk" }, t2.ctx))).toBe(
			true
		);
		expect(asked).toHaveLength(1);
	});

	it("allows one task at a time on a machine", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		const t = build({ script: [answerTurn("x")], leases: memoryLeaseStore() });
		const slow = t.runtime.snapshot.bind(t.runtime);
		t.runtime.snapshot = async () => {
			await gate;
			return slow();
		};
		const first = t.tool.execute({ goal: "look slowly" }, t.ctx);
		const second = await t.tool.execute({ goal: "look too" }, t.ctx);
		expect(second).toEqual({ error: expect.stringContaining("already in use") });
		release();
		await first;
		// Free again afterwards, even though the first one finished.
		expect("resultText" in (await t.tool.execute({ goal: "look again" }, t.ctx))).toBe(true);
	});

	it("releases the machine when the task fails, so the next one can run", async () => {
		const leases = memoryLeaseStore();
		const t = build({ script: [answerTurn("x")], leases });
		t.runtime.failNext.snapshot = new Error("boom");
		const first = await t.tool.execute({ goal: "look" }, t.ctx);
		expect("resultText" in first || "error" in first).toBe(true);
		expect("resultText" in (await t.tool.execute({ goal: "look again" }, t.ctx))).toBe(true);
	});

	it("asks the lease store for the device and the user, with a holder per call", async () => {
		const acquire = vi.fn(async () => ({ release: async () => {}, check: async () => true }));
		const t = build({ script: [answerTurn("x")], leases: { acquire } });
		await t.tool.execute({ goal: "look" }, t.ctx);
		expect(acquire).toHaveBeenCalledWith(
			laptop.id,
			expect.anything(),
			expect.stringContaining("call-uuid")
		);
	});

	it("stops with lease_lost when the machine's lease is lost before an action", async () => {
		const t = build({
			script: [callTurn("act", { actions: [{ type: "scroll" }] }), answerTurn("never")],
			leases: { acquire: async () => ({ release: async () => {}, check: async () => false }) },
		});
		const out = await t.tool.execute({ goal: "scroll" }, t.ctx);
		const body = JSON.parse((out as { resultText: string }).resultText);
		expect(body.stopped).toMatch(/another task took over/);
		expect(body).not.toHaveProperty("stopped_reason");
		expect(browseUpdates(t.updates).at(-1)).toMatchObject({
			status: "stopped",
			stoppedReason: "lease_lost",
		});
		expect(t.runtime.performed).toEqual([]);
	});

	it("reads the site lists again from settings for each task", async () => {
		const rulesNow = vi.fn(() => ({ allow: [], deny: [] }));
		const runtime = new FakeBrowserRuntime(pages());
		const tool = createBrowseTool({
			machines: [laptop],
			settings: settings(),
			ceiling: "ask",
			userId: new ObjectId(),
			runtimeFor: () => runtime,
			grantKeyFor: async () => FAKE_BROWSER_KEY,
			leases: memoryLeaseStore(),
			rulesNow,
			completeFor: () => scriptedModel([answerTurn("ok")]).complete,
		});
		tool.bind(turnDeps);
		await tool.execute({ goal: "look" }, { uuid: "u", toolCallId: "c" });
		expect(rulesNow).toHaveBeenCalled();
	});

	it("answers that browse was already tried once a turn has started three tasks", async () => {
		const t = build({
			script: [answerTurn("a"), answerTurn("b"), answerTurn("c"), answerTurn("d")],
		});
		for (let i = 0; i < 3; i++) {
			const ok = await t.tool.execute({ goal: `look ${i}` }, t.ctx);
			expect(ok).not.toHaveProperty("error");
		}
		const out = (await t.tool.execute({ goal: "look again" }, t.ctx)) as { error: string };
		expect(out.error).toMatch(/already been tried 3 times/);
		expect(out.error).toMatch(/ask/);
	});

	it("is refused after the user stopped the turn", async () => {
		const t = build({ script: [answerTurn("x")] });
		const out = await t.tool.execute(
			{ goal: "look" },
			{ ...t.ctx, abortSignal: AbortSignal.abort() }
		);
		expect(out).toEqual({ error: "Aborted by user" });
	});

	it("without a chat to ask in, a commit is refused rather than run", async () => {
		const runtime = new FakeBrowserRuntime(pages());
		const model = scriptedModel([
			callTurn("act", { actions: [{ type: "click", ref: "e1" }] }),
			answerTurn("could not pay"),
		]);
		const tool = createBrowseTool({
			machines: [laptop],
			settings: settings(),
			ceiling: "ask",
			userId: new ObjectId(),
			runtimeFor: () => runtime,
			grantKeyFor: async () => FAKE_BROWSER_KEY,
			leases: memoryLeaseStore(),
			completeFor: () => model.complete,
		});
		tool.bind(turnDeps);
		await tool.execute({ goal: "pay" }, { uuid: "u", toolCallId: "c" });
		expect(runtime.performed).toEqual([]);
	});
});

describe("browse: the page left open", () => {
	function withStore(store: ReturnType<typeof memoryKeptStore>, runtime: FakeBrowserRuntime) {
		const models: ReturnType<typeof scriptedModel>[] = [];
		const make = () => {
			const model = scriptedModel([answerTurn("done")]);
			models.push(model);
			return model;
		};
		const tool = createBrowseTool({
			machines: [laptop],
			settings: settings(),
			ceiling: "ask",
			userId: new ObjectId(),
			runtimeFor: () => runtime,
			grantKeyFor: async () => FAKE_BROWSER_KEY,
			leases: memoryLeaseStore(),
			keptStore: store,
			approver: async () => ({ verdict: "approved", id: "a" }),
			completeFor: () => make().complete,
		});
		tool.bind(turnDeps);
		return { tool, models };
	}
	const run = async (
		tool: ReturnType<typeof createBrowseTool>,
		conversationId: ObjectId,
		updates: MessageUpdate[]
	) =>
		tool.execute({ goal: "look" }, {
			uuid: "u",
			toolCallId: "c",
			conversationId,
			elicitationSink: { conversationId, emit: (u: MessageUpdate) => void updates.push(u) },
		} as never);

	it("resumes in the same conversation, never in another, and never shows the token", async () => {
		const store = memoryKeptStore();
		const runtime = new FakeBrowserRuntime(pages());
		const { tool, models } = withStore(store, runtime);
		const conversation = new ObjectId();
		const updates: MessageUpdate[] = [];
		const first = await run(tool, conversation, updates);
		const token = [...store.tokens.values()][0];
		expect(token).toBeTruthy();
		expect(runtime.calls.some((c) => c.tool === "resume")).toBe(false);
		expect(browseUpdates(updates).at(-1)?.leftOpen).toBeTruthy();

		await run(tool, conversation, updates);
		expect(runtime.calls.some((c) => c.tool === "resume")).toBe(true);

		runtime.calls.length = 0;
		await run(tool, new ObjectId(), updates);
		expect(runtime.calls.some((c) => c.tool === "resume")).toBe(false);

		// Server side only: not in what the chat model reads, nor in what the client is sent.
		expect(JSON.stringify(first)).not.toContain(token);
		expect(JSON.stringify(updates)).not.toContain(token);
		for (const model of models) expect(JSON.stringify(model.requests)).not.toContain(token);
	});
});

describe("browse: the tool description on sites that block anonymous browsers", () => {
	it("tells the model to suggest accepting the site's cookies or signing in to the site in the desktop browser panel, or taking over", () => {
		const description = build({ script: [] }).tool.definition.function.description ?? "";
		expect(description).toContain(
			"Some sites (Google services, airlines, shops) block or degrade anonymous automated browsers"
		);
		expect(description).toContain(
			"suggest that the user accept the site's cookies or sign in to it in the desktop browser panel, or take over"
		);
	});
});

describe("browse: the tool description on tabs", () => {
	it("says a lent tab continues across follow-ups in the same chat, and never opens a new tab for it", () => {
		const t = build({ script: [] });
		const description = t.tool.definition.function.description ?? "";
		expect(description).toContain("my tab");
		expect(description).toContain("never opens a new tab for it");
		expect(description).toContain("stays lent to this chat");
		expect(description).toContain(
			"follow-up requests in the same chat continue in it without asking again"
		);
		expect(description).toContain("never pass its address as `start_url`");
	});
});

describe("browse: a lent tab across requests", () => {
	const userPages = (): FakePage[] => [
		...pages(),
		{
			id: "form",
			url: "https://forms.example.com/jotform/abc",
			title: "Application form",
			userTab: true,
			elements: [{ ref: "e1", role: "textbox", name: "Name" }],
		},
	];
	function setupLent() {
		const runtime = new FakeBrowserRuntime(userPages());
		const store = memoryKeptStore();
		const asks: string[] = [];
		const scripts: ScriptedTurn[][] = [];
		const tool = createBrowseTool({
			machines: [laptop],
			settings: settings(),
			ceiling: "ask",
			userId: new ObjectId(),
			runtimeFor: () => runtime,
			grantKeyFor: async () => FAKE_BROWSER_KEY,
			leases: memoryLeaseStore(),
			keptStore: store,
			approver: async (ask) => {
				asks.push(ask.sentence);
				return { verdict: "approved", id: `a${asks.length}` };
			},
			completeFor: () => scriptedModel(scripts.shift() ?? [answerTurn("done")]).complete,
		});
		tool.bind(turnDeps);
		const run = (conversationId: ObjectId, script: ScriptedTurn[]) => {
			scripts.push(script);
			return tool.execute({ goal: "work on my tab" }, {
				uuid: "u",
				toolCallId: "c",
				conversationId,
				elicitationSink: { conversationId, emit: () => undefined },
			} as never);
		};
		return { runtime, store, asks, run };
	}
	const useForm = callTurn("act", { actions: [{ type: "use_tab", tab: "form" }] });

	it("asks once in a conversation, not again on the same site, and asks in another conversation", async () => {
		const { runtime, store, asks, run } = setupLent();
		const conversation = new ObjectId();
		await run(conversation, [callTurn("tabs", {}), useForm, answerTurn("done")]);
		expect(asks).toHaveLength(1);
		expect(store.lent.size).toBe(1);

		runtime.calls.length = 0;
		await run(conversation, [useForm, answerTurn("done again")]);
		expect(runtime.calls.some((c) => c.tool === "resume")).toBe(true);
		expect(asks).toHaveLength(1);

		// Another conversation sees a plain user tab.
		await run(new ObjectId(), [callTurn("tabs", {}), useForm, answerTurn("done")]);
		expect(asks).toHaveLength(2);
	});

	it("an unattended run never resumes a lent tab", async () => {
		const runtime = new FakeBrowserRuntime(userPages());
		const store = memoryKeptStore();
		const conversation = new ObjectId();
		const mk = (unattended: boolean, script: ScriptedTurn[]) => {
			const tool = createBrowseTool({
				machines: [laptop],
				settings: settings(),
				ceiling: "ask",
				userId: new ObjectId(),
				unattended,
				runtimeFor: () => runtime,
				grantKeyFor: async () => FAKE_BROWSER_KEY,
				leases: memoryLeaseStore(),
				keptStore: store,
				approver: async () => ({ verdict: "approved", id: "a" }),
				completeFor: () => scriptedModel(script).complete,
			});
			tool.bind(turnDeps);
			return () =>
				tool.execute({ goal: "work" }, {
					uuid: "u",
					toolCallId: "c",
					conversationId: conversation,
					elicitationSink: { conversationId: conversation, emit: () => undefined },
				} as never);
		};
		await mk(false, [callTurn("tabs", {}), useForm, answerTurn("done")])();
		expect(store.lent.size).toBe(1);
		runtime.calls.length = 0;
		await mk(true, [answerTurn("scheduled")])();
		expect(runtime.calls.some((c) => c.tool === "resume")).toBe(false);
	});

	it("a lent tab idle for an hour is a plain tab again (token and url)", async () => {
		let clock = Date.now();
		const store = memoryKeptStore(() => clock);
		const user = new ObjectId();
		await store.set("d", user, "c", {
			token: "t",
			id: "form",
			title: "x",
			url: "https://forms.example.com/jotform/abc",
			lent: true,
			origin: "https://forms.example.com",
		});
		expect(await store.get("d", user, "c")).toEqual({ token: "t", lent: true });
		expect(await store.url("d", user, "c")).toBe("https://forms.example.com/jotform/abc");
		clock += 61 * 60_000;
		expect(await store.get("d", user, "c")).toBeUndefined();
		expect(await store.url("d", user, "c")).toBeUndefined();
	});
});

describe("browse: when it is offered", () => {
	const base = {
		conv: { _id: new ObjectId(), plan: undefined, webSearch: undefined },
		toolsEnabled: true,
	};
	const offered = (params: Parameters<typeof getEnabledBuiltinTools>[0]) =>
		getEnabledBuiltinTools(params).some((t) => t.name === BROWSE_TOOL_NAME);
	const browse = {
		machines: [laptop],
		settings: settings(),
		ceiling: "ask" as const,
	};

	it("is offered with an online machine that has a browser", () => {
		expect(offered({ ...base, browse })).toBe(true);
	});
	it("is not offered without one, without tool calling, or when not resolved", () => {
		expect(offered({ ...base, browse: { ...browse, machines: [] } })).toBe(false);
		expect(offered({ ...base, toolsEnabled: false, browse })).toBe(false);
		expect(offered({ ...base })).toBe(false);
	});
	it("is offered with only the app's own window (no computer), or a refusal to say aloud", () => {
		const window = { windowId: "w".repeat(32) } as never;
		expect(offered({ ...base, browse: { ...browse, machines: [], window } })).toBe(true);
		expect(offered({ ...base, browse: { ...browse, machines: [], refusal: "No." } })).toBe(true);
		expect(
			offered({ ...base, toolsEnabled: false, browse: { ...browse, machines: [], window } })
		).toBe(false);
	});
	it("is marked as returning outside content", () => {
		const tool = getEnabledBuiltinTools({ ...base, browse }).find(
			(t) => t.name === BROWSE_TOOL_NAME
		);
		expect(tool?.definition.function.description).toContain("comes from outside");
	});
	it("leads with the capability and says so in the prompt exactly when it is offered", async () => {
		const { buildToolPreprompt } = await import("$lib/server/textGeneration/utils/toolPrompt");
		const withBrowse = getEnabledBuiltinTools({ ...base, browse });
		const tool = withBrowse.find((t) => t.name === BROWSE_TOOL_NAME);
		expect(tool?.definition.function.description).toMatch(
			/^Drive a real web browser on the user's own computer: /
		);
		const tools = withBrowse.map((t) => t.definition);
		const on = buildToolPreprompt(tools, undefined, withBrowse);
		expect(on).toContain("you CAN use a real web browser");
		// Cache-stable: nothing of the page or the machine's state is in the line.
		expect(buildToolPreprompt(tools, undefined, withBrowse)).toBe(on);
		const plain = getEnabledBuiltinTools({ ...base });
		const off = buildToolPreprompt(
			plain.map((t) => t.definition),
			undefined,
			plain
		);
		expect(off).not.toContain("real web browser on the user's own computer");
	});
	it("is not available to a delegated sub-agent", () => {
		expect(SUBAGENT_BUILTIN_TOOLS.has(BROWSE_TOOL_NAME)).toBe(false);
	});
});

describe("openAiComplete", () => {
	const turn = {
		choices: [
			{
				finish_reason: "tool_calls",
				message: {
					content: null,
					tool_calls: [{ id: "c1", type: "function", function: { name: "act", arguments: "{}" } }],
				},
			},
		],
		usage: { total_tokens: 321 },
	};

	function deps(create: ReturnType<typeof vi.fn>, sampling: { temperature?: number } = {}) {
		return {
			openai: { chat: { completions: { create } } },
			completionBase: {
				model: "chat-model",
				temperature: 0.9,
				...sampling,
				max_tokens: 900,
				tools: [{ type: "function" }],
				tool_choice: "auto",
				stream: true,
			},
			requestHeaders: {
				Authorization: "Bearer user-token",
				"ChatUI-Conversation-ID": "c",
				"x-pystino-tag": "turn:m1",
				"x-bill-to": "org-1",
			},
		} as unknown as NestedAgentDeps;
	}

	it("calls the gateway with the user's own token, without the chat's tools", async () => {
		const create = vi.fn(async () => turn);
		const complete = openAiComplete(deps(create), "chat-model", true);
		const result = await complete({ messages: [{ role: "user", content: "hi" }], tools: [] });
		const [request, options] = create.mock.calls[0] as unknown as [
			Record<string, unknown>,
			{ headers: Record<string, string> },
		];
		expect(options.headers.Authorization).toBe("Bearer user-token");
		expect(options.headers["x-pystino-tag"]).toBe("turn:m1");
		expect(options.headers["x-bill-to"]).toBe("org-1");
		expect(request).toMatchObject({ model: "chat-model", stream: false, temperature: 0.9 });
		expect(request.tools).toBeUndefined();
		expect(request.tool_choice).toBeUndefined();
		expect(result).toEqual({
			content: null,
			toolCalls: [{ id: "c1", name: "act", arguments: "{}" }],
			finishReason: "tool_calls",
			totalTokens: 321,
		});
	});

	it("does not carry the chat model's sampling over to another model", async () => {
		const create = vi.fn(async () => turn);
		const complete = openAiComplete(deps(create), "browser-model", false);
		await complete({ messages: [], tools: [{ type: "function", function: { name: "act" } }] });
		const [request] = create.mock.calls[0] as unknown as [Record<string, unknown>];
		expect(request.model).toBe("browser-model");
		expect(request.temperature).toBe(BROWSE_TEMPERATURE);
		expect(request.max_tokens).toBeUndefined();
		expect(request.tool_choice).toBe("auto");
	});

	it("sends a sub-agent's model only a thinking level it takes (C280)", async () => {
		const { default: OpenAI } = await import("openai");
		const { guardReasoningEffort, forgetLearnedEfforts } =
			await import("$lib/server/reasoningEffort");
		forgetLearnedEfforts();
		const wire: Record<string, unknown>[] = [];
		const qwen = {
			reasoningEfforts: ["off", "low", "high", "xhigh"],
			defaultReasoningEffort: "medium",
		};
		const openai = new OpenAI({
			apiKey: "k",
			baseURL: "http://gw.test.invalid/v1",
			maxRetries: 0,
			fetch: guardReasoningEffort(
				async (_url, init) => {
					wire.push(JSON.parse(String(init?.body)));
					return new Response(JSON.stringify(turn), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				},
				async (id) => (id === "spark/qwen4" ? qwen : undefined)
			),
		});
		// The main turn is on High; the browse model is another one (sameModel false), so the request
		// carries no level of its own and the gateway's default ("medium", refused here) would apply.
		const other = { ...deps(vi.fn()), openai } as NestedAgentDeps;
		(other.completionBase as Record<string, unknown>).reasoning_effort = "high";
		await openAiComplete(other, "spark/qwen4", false)({ messages: [] });
		expect(wire[0].reasoning_effort).toBe("high");
		// The same model with a level carried over that it does not take: mapped.
		(other.completionBase as Record<string, unknown>).reasoning_effort = "medium";
		(other.completionBase as Record<string, unknown>).model = "spark/qwen4";
		await openAiComplete(other, "spark/qwen4", true)({ messages: [] });
		expect(wire[1].reasoning_effort).toBe("high");
	});

	it("samples at 0.2 for a model with no temperature of its own, and keeps one it has", async () => {
		expect(BROWSE_TEMPERATURE).toBe(0.2);
		const bare = vi.fn(async () => turn);
		await openAiComplete(
			deps(bare, { temperature: undefined }),
			"chat-model",
			true
		)({ messages: [] });
		expect((bare.mock.calls[0] as unknown as [Record<string, unknown>])[0].temperature).toBe(0.2);
		const own = vi.fn(async () => turn);
		await openAiComplete(deps(own, { temperature: 0.7 }), "chat-model", true)({ messages: [] });
		expect((own.mock.calls[0] as unknown as [Record<string, unknown>])[0].temperature).toBe(0.7);
	});
});

describe("browse: which computer (rules, never the model)", () => {
	const chosen =
		(index: number, remember: boolean): ComputerAsker =>
		async (options) => ({
			verdict: "chosen",
			machine: options[index],
			remember,
		});

	it("uses the only ready computer without asking", async () => {
		const asker = vi.fn();
		const t = build({ script: [answerTurn("ok")], machines: [laptop], asker });
		const out = await t.tool.execute({ goal: "look" }, t.ctx);
		expect("resultText" in out).toBe(true);
		expect(asker).not.toHaveBeenCalled();
		expect(t.remembered).toEqual([[t.ctx.conversationId.toString(), laptop.id]]);
	});

	it("keeps a conversation on its computer, and says it is offline rather than jumping", async () => {
		const conversationId = new ObjectId();
		const choice = memoryChoiceStore({
			devices: { [laptop.id]: "Laptop", [desk.id]: "Desk" },
			conversation: { [conversationId.toString()]: desk.id },
		});
		const asker = vi.fn();
		const t = build({ script: [answerTurn("ok")], machines: [laptop], choice, asker });
		t.ctx.conversationId = conversationId;
		expect(await t.tool.execute({ goal: "look" }, t.ctx)).toEqual({ error: "Desk is offline." });
		expect(asker).not.toHaveBeenCalled();
		// Ready: used, even with another one ready and a different default.
		const t2 = build({
			script: [answerTurn("ok")],
			machines: [laptop, desk],
			choice: memoryChoiceStore({
				devices: { [laptop.id]: "Laptop", [desk.id]: "Desk" },
				conversation: { [conversationId.toString()]: desk.id },
				default: laptop.id,
			}),
			asker,
		});
		t2.ctx.conversationId = conversationId;
		await t2.tool.execute({ goal: "look" }, t2.ctx);
		expect(t2.remembered[0][1]).toBe(desk.id);
	});

	it("uses the user's default, and stops when it is offline", async () => {
		const choice = memoryChoiceStore({
			devices: { [laptop.id]: "Laptop", [desk.id]: "Desk" },
			default: desk.id,
		});
		const t = build({ script: [answerTurn("ok")], machines: [laptop, desk], choice });
		await t.tool.execute({ goal: "look" }, t.ctx);
		expect(t.remembered[0][1]).toBe(desk.id);
		const off = build({ script: [answerTurn("ok")], machines: [laptop], choice });
		expect(await off.tool.execute({ goal: "look" }, off.ctx)).toEqual({
			error: "Desk is offline.",
		});
	});

	it("asks which computer, saves the default when remembered, and runs there", async () => {
		const t = build({
			script: [answerTurn("ok")],
			machines: [laptop, desk],
			asker: chosen(1, true),
		});
		const out = await t.tool.execute({ goal: "look" }, t.ctx);
		expect("resultText" in out).toBe(true);
		expect(t.defaults).toEqual([desk.id]);
		expect(t.remembered[0][1]).toBe(desk.id);
	});

	it("does not save a default when 'Remember as default' is cleared", async () => {
		const t = build({
			script: [answerTurn("ok")],
			machines: [laptop, desk],
			asker: chosen(0, false),
		});
		await t.tool.execute({ goal: "look" }, t.ctx);
		expect(t.defaults).toEqual([]);
		expect(t.remembered[0][1]).toBe(laptop.id);
	});

	it("returns an error that tells the model not to choose when nobody answers", async () => {
		const t = build({
			script: [answerTurn("ok")],
			machines: [laptop, desk],
			asker: async () => ({ verdict: "expired" }),
		});
		const out = await t.tool.execute({ goal: "look" }, t.ctx);
		expect(out).toEqual({ error: expect.stringContaining("Do not choose one for them") });
		expect(t.runtime.calls).toEqual([]);
	});

	it("ignores a hint the user's message does not name, and in an unattended run", async () => {
		const asker = vi.fn(async (options: Array<{ id: string; name: string }>) => ({
			verdict: "chosen" as const,
			machine: options[0],
			remember: false,
		}));
		const t = build({
			script: [answerTurn("x")],
			machines: [laptop, desk],
			asker,
			userText: "look at the news",
		});
		await t.tool.execute({ goal: "look", machine: "Desk" }, t.ctx);
		expect(asker).toHaveBeenCalledTimes(1);
		expect(t.remembered[0][1]).toBe(laptop.id);
		const u = build({
			script: [answerTurn("x")],
			machines: [laptop, desk],
			asker,
			unattended: true,
			userText: "use Desk",
		});
		const out = await u.tool.execute({ goal: "look", machine: "Desk" }, u.ctx);
		expect(out).toEqual({ error: expect.stringContaining("Do not choose one yourself") });
		expect(asker).toHaveBeenCalledTimes(1);
	});

	it("never asks in an unattended run: it explains, and does not pick", async () => {
		const asker = vi.fn();
		const t = build({
			script: [answerTurn("ok")],
			machines: [laptop, desk],
			unattended: true,
			asker,
		});
		const out = await t.tool.execute({ goal: "look" }, t.ctx);
		expect(out).toEqual({ error: expect.stringContaining("Do not choose one yourself") });
		expect(asker).not.toHaveBeenCalled();
		expect(t.runtime.calls).toEqual([]);
	});
});

describe("browse: goal scoping and open_only", () => {
	const description = () => {
		const t = build({ script: [] });
		return t.tool.definition.function.description ?? "";
	};

	it("tells the model the goal is only the latest request, and what the machine argument is", () => {
		const text = description();
		expect(text).toContain("ONLY the user's latest request");
		expect(text).toContain("never resume, repeat or continue an earlier plan");
		expect(text).toContain("do not name a site");
		expect(text).toContain("`machine` is only a hint");
		expect(text).toContain("open_only");
	});

	it("the prompt line scopes the goal too", () => {
		const t = build({ script: [] });
		expect(t.tool.preprompt).toContain("latest message alone");
		expect(t.tool.preprompt).toContain("open_only");
	});

	it("opens a page and ties it to the conversation with no task and no model call", async () => {
		const kept = memoryKeptStore();
		const t = build({ script: [], keptStore: kept });
		const out = await t.tool.execute(
			{ open_only: true, start_url: "https://shop.example.com/cart" },
			t.ctx
		);
		const body = JSON.parse((out as { resultText: string }).resultText);
		expect(body).toMatchObject({
			opened: true,
			computer: "Laptop",
			url: "https://shop.example.com/cart",
		});
		expect(t.runtime.calls.map((c) => c.tool)).toEqual(["open"]);
		expect(t.models).toEqual([]);
		expect(kept.tokens.size).toBe(1);
	});
});

describe("browse: open_only to another site", () => {
	const convId = () => new ObjectId();
	async function withKept(
		url: string,
		options: { unattended?: boolean; approve?: "approved" | "denied" } = {}
	) {
		const kept = memoryKeptStore();
		const t = build({
			script: [],
			keptStore: kept,
			approve: options.approve,
			unattended: options.unattended,
		});
		const key = t.ctx.conversationId.toString();
		await kept.set(laptop.id, new ObjectId(), key, { token: "k", id: "x", title: "", url });
		return { t, kept };
	}

	it("opens directly with no kept page, or on the same site", async () => {
		const none = build({ script: [], keptStore: memoryKeptStore() });
		await none.tool.execute(
			{ open_only: true, start_url: "https://shop.example.com/cart" },
			none.ctx
		);
		expect(none.asks).toEqual([]);
		expect(none.runtime.calls.map((c) => c.tool)).toEqual(["open"]);
		const { t } = await withKept("https://shop.example.com/a?token=1");
		await t.tool.execute(
			{ open_only: true, start_url: "https://www.shop.example.com/cart" },
			t.ctx
		);
		expect(t.asks).toEqual([]);
		expect(t.runtime.calls.map((c) => c.tool)).toEqual(["open"]);
	});

	it("asks first when it would change site, and opens only when allowed", async () => {
		const { t } = await withKept("https://shop.example.com/a");
		await t.tool.execute({ open_only: true, start_url: "https://news.example.net/" }, t.ctx);
		expect(t.asks).toHaveLength(1);
		expect(t.asks[0]).toContain("leaving shop.example.com");
		expect(t.runtime.calls.map((c) => c.tool)).toEqual(["open"]);
		const denied = await withKept("https://shop.example.com/a", { approve: "denied" });
		const out = await denied.t.tool.execute(
			{ open_only: true, start_url: "https://news.example.net/" },
			denied.t.ctx
		);
		expect(out).toEqual({ error: expect.stringContaining("did not allow") });
		expect(denied.t.runtime.calls).toEqual([]);
	});

	it("is refused in an unattended run when it would change site", async () => {
		const { t } = await withKept("https://shop.example.com/a", { unattended: true });
		const out = await t.tool.execute(
			{ open_only: true, start_url: "https://news.example.net/" },
			t.ctx
		);
		expect(out).toEqual({ error: expect.stringContaining("nobody is here to ask") });
		expect(t.runtime.calls).toEqual([]);
		void convId;
	});
});

describe("modelFacingResult: writes", () => {
	const base = { result: "Saved.", final_url: "https://x.test/", steps: 3 };

	it("tells the chat model plainly when a write could not be confirmed", () => {
		const out = modelFacingResult({
			...base,
			writes: [{ action: 'Click "Save" on x.test', confirmed: false }],
		});
		expect(out.unconfirmed_writes).toMatch(
			/Not confirmed: Click "Save" on x\.test\..*do not say it was saved/
		);
		expect(out.writes).toEqual([{ action: 'Click "Save" on x.test', confirmed: false }]);
	});

	it("says nothing extra when every write was confirmed, or there was none", () => {
		expect(
			modelFacingResult({
				...base,
				writes: [{ action: "Click Save", confirmed: true, evidence: "toast" }],
			}).unconfirmed_writes
		).toBeUndefined();
		expect(modelFacingResult(base).unconfirmed_writes).toBeUndefined();
	});
});
