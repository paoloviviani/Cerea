import { storeUserVersion } from "#lib/server/execution/userVersion.ts";
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { ObjectId } from "mongodb";
import {
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { McpFlowResult } from "./mcp/runMcpFlow";
import type { TextGenerationContext } from "./types";

const mocks = vi.hoisted(() => ({
	runMcpFlow: vi.fn(),
	generate: vi.fn(),
	memoryEnabled: vi.fn(() => true),
	releaseTurnLock: vi.fn(async () => undefined),
	assembleSkillsContext: vi.fn(async (): Promise<{ preprompt?: string; mentioned: string[] }> => ({
		preprompt: undefined,
		mentioned: [],
	})),
}));

vi.mock("#lib/server/memoryEnabled.ts", () => ({ memoryEnabled: mocks.memoryEnabled }));
vi.mock("./mcp/runMcpFlow", () => ({ runMcpFlow: mocks.runMcpFlow }));
vi.mock("#lib/server/documents/live/turnLock.ts", () => ({
	releaseTurnLock: mocks.releaseTurnLock,
}));
vi.mock("./generate", () => ({ generate: mocks.generate }));
vi.mock("#lib/server/skills/prompt.ts", () => ({
	assembleSkillsContext: mocks.assembleSkillsContext,
}));
// eslint-disable-next-line require-yield
async function* noUpdates() {
	return undefined;
}

vi.mock("./title", () => ({ generateTitleForConversation: noUpdates }));
vi.mock("../endpoints/preprocessMessages", () => ({
	preprocessMessages: async (messages: unknown) => messages,
}));

const { textGeneration } = await import("./index");

const STREAM_UPDATE: MessageUpdate = { type: MessageUpdateType.Stream, token: "hello" };
const TOOL_UPDATE: MessageUpdate = {
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Call,
	uuid: "tool-1",
	call: { name: "hf_fs", parameters: {} },
};

/** An MCP flow that yields `updates`, then either returns `result` or throws `error`. */
function mcpFlow({
	updates = [] as MessageUpdate[],
	result = "completed" as McpFlowResult,
	error,
}: {
	updates?: MessageUpdate[];
	result?: McpFlowResult;
	error?: Error;
}) {
	return async function* () {
		for (const update of updates) yield update;
		if (error) throw error;
		return result;
	};
}

function makeContext(): TextGenerationContext {
	return {
		model: { id: "test/model", name: "test/model" },
		conv: { _id: new ObjectId(), preprompt: undefined },
		messages: [{ from: "user", content: "please @csv-shaping this file" }],
		abortController: new AbortController(),
		locals: { user: { _id: new ObjectId() } },
	} as unknown as TextGenerationContext;
}

async function collect(ctx: TextGenerationContext) {
	const updates: MessageUpdate[] = [];
	for await (const update of textGeneration(ctx)) {
		// Keepalive ticks carry no content.
		if (update.type === MessageUpdateType.Status && update.status === MessageUpdateStatus.KeepAlive)
			continue;
		updates.push(update);
	}
	return updates;
}

// `collections` in database.ts is assigned when the connection is ready, not when the module loads.
// `textGeneration` reads it on its first line (`withArtifactEdits`), so a spec that does not wait
// races the connection: alone it wins, behind other specs on a busy worker it loses and reads
// `undefined.artifactEdits` (#590).
beforeAll(async () => {
	await ready;
}, 30000);

beforeEach(() => {
	mocks.runMcpFlow.mockReset();
	mocks.generate.mockReset();
	mocks.generate.mockImplementation(noUpdates);
	mocks.memoryEnabled.mockReset();
	mocks.memoryEnabled.mockReturnValue(true);
	mocks.assembleSkillsContext.mockReset();
	mocks.assembleSkillsContext.mockImplementation(async () => ({
		preprompt: undefined,
		mentioned: [],
	}));
});

describe("textGeneration MCP fallback", () => {
	it("falls back to plain generation when MCP never ran", async () => {
		mocks.runMcpFlow.mockImplementation(mcpFlow({ result: "not_applicable" }));

		await collect(makeContext());

		expect(mocks.generate).toHaveBeenCalledTimes(1);
	});

	it("does not fall back once MCP has answered", async () => {
		mocks.runMcpFlow.mockImplementation(mcpFlow({ updates: [STREAM_UPDATE], result: "completed" }));

		await collect(makeContext());

		expect(mocks.generate).not.toHaveBeenCalled();
	});

	// Regression: exhausting the tool rounds used to re-run the turn with no tools.
	it("does not fall back when MCP exhausted its tool rounds", async () => {
		mocks.runMcpFlow.mockImplementation(mcpFlow({ updates: [TOOL_UPDATE], result: "exhausted" }));

		await collect(makeContext());

		expect(mocks.generate).not.toHaveBeenCalled();
	});

	// runMcpFlow catches its own errors, so a post-output failure can reach the caller as
	// "not_applicable" rather than a throw. Falling back on that is the same discard.
	it("does not fall back on not_applicable once output has been produced", async () => {
		mocks.runMcpFlow.mockImplementation(
			mcpFlow({ updates: [TOOL_UPDATE], result: "not_applicable" })
		);

		await collect(makeContext());

		expect(mocks.generate).not.toHaveBeenCalled();
	});

	// Regression: the same discard, reached via the error path.
	it("surfaces a failure that happens after MCP produced output", async () => {
		mocks.runMcpFlow.mockImplementation(
			mcpFlow({ updates: [TOOL_UPDATE], error: new Error("upstream exploded") })
		);

		await expect(collect(makeContext())).rejects.toThrow("upstream exploded");
		expect(mocks.generate).not.toHaveBeenCalled();
	});

	it("still falls back when MCP fails before producing output", async () => {
		mocks.runMcpFlow.mockImplementation(mcpFlow({ error: new Error("mcp server down") }));

		await collect(makeContext());

		expect(mocks.generate).toHaveBeenCalledTimes(1);
	});
});

describe("textGeneration and a file saved from the user's own app", () => {
	it("tells a generation without tools what a small text file says now", async () => {
		const ctx = makeContext();
		const saved = await storeUserVersion({
			conversationId: ctx.conv._id,
			name: "notes.txt",
			mime: "text/plain",
			bytes: Buffer.from("the new line"),
			baseSha: "0".repeat(64),
			tool: "app_edit",
			summary: "Edited in your own app",
			messageId: "m1",
			rowFields: {},
		});
		expect(saved.ok).toBe(true);
		// On every branch: the context here has no messages of its own.
		await collections.codeExecutionOutputs.updateMany(
			{ conversationId: ctx.conv._id },
			{ $unset: { messageIds: "" } }
		);
		mocks.runMcpFlow.mockImplementation(mcpFlow({ result: "not_applicable" }));

		await collect(ctx);

		expect(mocks.generate.mock.calls[0][2]).toContain("the new line");
	});
});

describe("textGeneration and a PDF the user edited (ADR 0168)", () => {
	it("tells a generation without tools once that it cannot read the notes", async () => {
		const ctx = makeContext();
		await collections.codeExecutionOutputs.insertOne({
			_id: new ObjectId(),
			conversationId: ctx.conv._id,
			name: "report.pdf",
			sha256: "1".repeat(64),
			mime: "application/pdf",
			size: 1,
			gridFsId: new ObjectId(),
			version: 2,
			tool: "pdf_editor",
			createdAt: new Date(),
		});
		mocks.runMcpFlow.mockImplementation(mcpFlow({ result: "not_applicable" }));

		await collect(ctx);
		await collect(ctx);

		expect(mocks.generate.mock.calls[0][2]).toContain("You have no tool here");
		expect(mocks.generate.mock.calls[1][2]).not.toContain("You have no tool here");
	});
});

describe("textGeneration without tools", () => {
	/** Runs the real `generate` and returns the messages the endpoint would send. */
	async function outgoing(
		model: Record<string, unknown>,
		flow: Parameters<typeof mcpFlow>[0],
		change: (ctx: ReturnType<typeof makeContext>) => void = () => {}
	) {
		const { generate } = await vi.importActual<typeof import("./generate")>("./generate");
		const { prepareMessagesWithFiles } = await import("./utils/prepareFiles");
		let sent: unknown;
		const endpoint = async (params: Parameters<TextGenerationContext["endpoint"]>[0]) => {
			sent = await prepareMessagesWithFiles(
				params.messages,
				async () => undefined as never,
				false,
				{
					turnContext: params.turnContext,
				}
			);
			return (async function* () {})();
		};
		mocks.generate.mockImplementation(generate);
		mocks.runMcpFlow.mockImplementation(mcpFlow(flow));
		const ctx = makeContext();
		ctx.model = { ...ctx.model, parameters: {}, ...model } as never;
		ctx.endpoint = endpoint as never;
		ctx.promptedAt = new Date();
		change(ctx);
		await collect(ctx);
		return JSON.stringify(sent);
	}

	it("tells a model that cannot use tools, on the latest user message", async () => {
		const sent = await outgoing({ supportsTools: false }, { result: "not_applicable" });
		expect(sent).toContain("you have no tools to call");
		expect(sent).toContain("please @csv-shaping this file");
	});

	it("tells a model whose tools the user switched off", async () => {
		const sent = await outgoing(
			{ supportsTools: true },
			{ result: "not_applicable" },
			(ctx) => (ctx.forceTools = false)
		);
		expect(sent).toContain("you have no tools to call");
	});

	it("tells a tool-capable model whose tool flow failed before any output", async () => {
		const sent = await outgoing({ supportsTools: true }, { error: new Error("mcp server down") });
		expect(sent).toContain("please @csv-shaping this file");
		expect(sent).toContain("no tools can be called for it");
		expect(sent).not.toContain("this model cannot use tools");
		expect(sent).not.toContain("Tools did run earlier");
	});

	it("says that earlier calls are not all shown when the branch has some", async () => {
		const sent = await outgoing(
			{ supportsTools: true },
			{ error: new Error("mcp server down") },
			(ctx) => {
				const last = ctx.messages[ctx.messages.length - 1];
				last.updates = [...(last.updates ?? []), TOOL_UPDATE];
			}
		);
		expect(sent).toContain("Tools did run earlier in this conversation");
	});

	it("adds nothing when the tool flow answers", async () => {
		mocks.runMcpFlow.mockImplementation(mcpFlow({ updates: [STREAM_UPDATE], result: "completed" }));
		await collect(makeContext());
		expect(mocks.generate).not.toHaveBeenCalled();
		expect(JSON.stringify(mocks.runMcpFlow.mock.calls[0][0].turnContext ?? "")).not.toContain(
			"no tools"
		);
	});
});

describe("textGeneration skills", () => {
	// Stage 1 rides the normal turn: the frontmatter list reaches the model
	// flow inside the preprompt, which is what the model matches against —
	// and what it loads bodies from, mid-turn, through `load_skill`.
	it("carries the skill context into the model flow", async () => {
		mocks.assembleSkillsContext.mockImplementation(async () => ({
			preprompt: "## Skills\n\n- `csv-shaping`: Reshape CSV.",
			mentioned: [],
		}));
		mocks.runMcpFlow.mockImplementation(mcpFlow({ result: "not_applicable" }));

		await collect(makeContext());

		expect(mocks.assembleSkillsContext).toHaveBeenCalledTimes(1);
		const flowArgs = mocks.runMcpFlow.mock.calls[0]?.[0] as { preprompt?: string };
		expect(flowArgs.preprompt).toContain("## Skills");
	});

	it("loads the mentioned body up front on an @name mention", async () => {
		mocks.assembleSkillsContext.mockImplementation(async () => ({
			preprompt: "## Skills\n\n## Skill: csv-shaping\n\n# CSV shaping",
			mentioned: ["csv-shaping"],
		}));
		mocks.runMcpFlow.mockImplementation(mcpFlow({ result: "not_applicable" }));

		const ctx = makeContext();
		await collect(ctx);

		// The mention text the person typed is what selected the body.
		expect(mocks.assembleSkillsContext).toHaveBeenCalledWith(
			expect.anything(),
			"please @csv-shaping this file"
		);
		const flowArgs = mocks.runMcpFlow.mock.calls[0]?.[0] as { preprompt?: string };
		expect(flowArgs.preprompt).toContain("## Skill: csv-shaping");
	});

	it("still runs the turn when skill loading fails", async () => {
		mocks.assembleSkillsContext.mockRejectedValue(new Error("store down"));
		mocks.runMcpFlow.mockImplementation(mcpFlow({ result: "not_applicable" }));

		await collect(makeContext());

		expect(mocks.generate).toHaveBeenCalledTimes(1);
	});
});

describe("textGeneration gives back the files it locked (turn-based editing, ADR 0135)", () => {
	beforeEach(() => {
		mocks.releaseTurnLock.mockClear();
		mocks.generate.mockImplementation(async function* () {});
	});
	const withMessage = (id: string | undefined) =>
		({ ...makeContext(), messageId: id }) as TextGenerationContext;

	it("releases at the end of a finished turn", async () => {
		mocks.runMcpFlow.mockImplementation(mcpFlow({ updates: [STREAM_UPDATE] }));
		const ctx = withMessage("turn-1");
		await collect(ctx);
		expect(mocks.releaseTurnLock).toHaveBeenCalledWith(ctx.conv._id, "turn-1");
	});

	it("releases when the turn fails", async () => {
		mocks.runMcpFlow.mockImplementation(
			mcpFlow({ updates: [STREAM_UPDATE], error: new Error("boom") })
		);
		const ctx = withMessage("turn-2");
		await expect(collect(ctx)).rejects.toThrow();
		expect(mocks.releaseTurnLock).toHaveBeenCalledWith(ctx.conv._id, "turn-2");
	});

	it("has nothing to release for a run with no assistant message", async () => {
		mocks.runMcpFlow.mockImplementation(mcpFlow({ updates: [STREAM_UPDATE] }));
		await collect(withMessage(undefined));
		expect(mocks.releaseTurnLock).not.toHaveBeenCalled();
	});
});

describe("textGeneration abort", () => {
	it("does not fall back or throw when the user aborts", async () => {
		const ctx = makeContext();
		ctx.abortController.abort();
		mocks.runMcpFlow.mockImplementation(
			mcpFlow({ updates: [STREAM_UPDATE], error: new Error("Request was aborted") })
		);

		await collect(ctx);

		expect(mocks.generate).not.toHaveBeenCalled();
	});
});

describe("textGeneration project memory", () => {
	// The project's notes ride the preprompt of that project's own chats and
	// nobody else's: gated by the conversation's `projectId`, by current
	// membership, and by the deployment flag — and placed after the personal
	// block.
	const ownerId = new ObjectId();
	const projectId = new ObjectId();
	const otherProjectId = new ObjectId();

	async function flowPreprompt(conv: Record<string, unknown>, userId = ownerId) {
		mocks.runMcpFlow.mockImplementation(mcpFlow({ result: "not_applicable" }));
		const ctx = makeContext();
		ctx.conv = { _id: new ObjectId(), preprompt: undefined, ...conv } as never;
		ctx.locals = { user: { _id: userId } } as never;
		await collect(ctx);
		return (mocks.runMcpFlow.mock.calls.at(-1)?.[0] as { preprompt?: string }).preprompt ?? "";
	}

	beforeEach(async () => {
		// `collections` is assigned when `ready` settles: read the live binding through the module
		// after `await ready`, never a copy destructured before it (undefined on a slow start; C208).
		const database = await import("#lib/server/database.ts");
		await database.ready;
		const collections = database.collections;
		await collections.projects.deleteMany({ _id: { $in: [projectId, otherProjectId] } });
		await collections.projectMemories.deleteMany({
			projectId: { $in: [projectId, otherProjectId] },
		});
		await collections.memories.deleteMany({ userId: ownerId });
		await collections.settings.deleteMany({ userId: ownerId as never });
		const base = {
			userId: ownerId,
			name: "P",
			instructions: "",
			knowledgeBaseIds: [],
			shares: [],
			indexPastChats: false,
			retrievalLimit: 6,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		await collections.projects.insertMany([
			{ _id: projectId, ...base },
			{ _id: otherProjectId, ...base, userId: new ObjectId() },
		] as never);
		const now = new Date();
		await collections.projectMemories.insertMany([
			{
				_id: new ObjectId(),
				projectId,
				text: "Deploys go through the release branch.",
				source: "user",
				authorUserId: ownerId,
				createdAt: now,
				updatedAt: now,
			},
			{
				_id: new ObjectId(),
				projectId: otherProjectId,
				text: "Somebody else's secret plan.",
				source: "user",
				authorUserId: new ObjectId(),
				createdAt: now,
				updatedAt: now,
			},
		]);
	});

	it("puts the project's notes in a chat that belongs to the project", async () => {
		const preprompt = await flowPreprompt({ projectId });
		expect(preprompt).toContain("Project memory");
		expect(preprompt).toContain("Deploys go through the release branch.");
	});

	it("leaves them out of a chat outside any project", async () => {
		const preprompt = await flowPreprompt({});
		expect(preprompt).not.toContain("Project memory");
		expect(preprompt).not.toContain("release branch");
	});

	it("never shows another project's notes, or the notes to a non-member", async () => {
		// A chat pointing at a project the person neither owns nor has a share on.
		const preprompt = await flowPreprompt({ projectId: otherProjectId });
		expect(preprompt).not.toContain("Somebody else's secret plan.");
		// And a stranger holding a chat whose projectId is the owner's project.
		const stranger = await flowPreprompt({ projectId }, new ObjectId());
		expect(stranger).not.toContain("release branch");
	});

	it("comes after the personal memory block", async () => {
		const database = await import("#lib/server/database.ts");
		await database.ready;
		const collections = database.collections;
		await collections.settings.insertOne({ userId: ownerId, memoryEnabled: true } as never);
		await collections.memories.insertOne({
			_id: new ObjectId(),
			userId: ownerId,
			text: "Prefers Italian.",
			source: "user",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const preprompt = await flowPreprompt({ projectId });
		expect(preprompt.indexOf("Prefers Italian.")).toBeGreaterThan(-1);
		expect(preprompt.indexOf("Prefers Italian.")).toBeLessThan(preprompt.indexOf("Project memory"));
	});

	it("is off with the deployment switch", async () => {
		mocks.memoryEnabled.mockReturnValue(false);
		expect(await flowPreprompt({ projectId })).not.toContain("Project memory");
	});
});
