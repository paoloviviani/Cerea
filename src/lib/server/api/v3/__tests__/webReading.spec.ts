/**
 * The chat page's data read from the public API (`utils/apiReply.ts`) against what the page reads
 * today: the same stored chat through both, and the same recorded run through both streams.
 *
 * What differs on purpose is taken out by `comparable`, each with its reason there; nothing else
 * may differ.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import superjson from "superjson";

import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageElicitationUpdateType,
	MessageReasoningUpdateType,
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";
import { collectArtifacts } from "#lib/utils/artifacts.ts";
import { liveReply, storedConversation } from "#lib/utils/apiReply.ts";
import { consumeMessageUpdates } from "#lib/utils/consumeMessageUpdates.ts";
import type { ConversationData } from "#lib/utils/pendingConversation.ts";
import { ReplyParser, writePart, type WritablePart } from "#lib/utils/replyParts.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { createTestUser, createTestConversation, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { appToken } = await import("./apiHarness.ts");
const { applyUpdateToMessage } = await import("#lib/server/generation/applyUpdate.ts");
const { compressUpdatesForStorage } = await import("#lib/server/generation/compressUpdates.ts");
const oldLoad = await import("../../../../../routes/api/v2/conversations/[id]/+server.ts");
const oldStream = await import("../../../../../routes/conversation/[id]/stream/+server.ts");
const one = await import("../../../../../routes/api/v3/conversations/[id]/+server.ts");
const list = await import("../../../../../routes/api/v3/conversations/[id]/messages/+server.ts");
const events =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/events/+server.ts");

afterEach(async () => {
	await cleanupTestData();
	await Promise.all(
		[
			collections.generationEvents,
			collections.generations,
			collections.turnStates,
			collections.artifactEdits,
			collections.codeRunFiles,
			collections.appSignIns,
		].map((c) => c.deleteMany({}))
	);
});

type Headers = Record<string, string>;
type Owner = Awaited<ReturnType<typeof createTestUser>>;

function request(
	handler: RequestHandler,
	routeId: string,
	params: Headers,
	headers: Headers,
	query = ""
) {
	const path = routeId.replace(/\[(\w+)\]/g, (_, name) => params[name]) + query;
	return testRequest(handler, {
		path,
		params,
		headers,
		routeId: routeId as RequestEvent["route"]["id"],
	});
}

async function oldPayload(owner: Owner, id: string): Promise<ConversationData> {
	const res = await oldLoad.GET({ locals: owner.locals, params: { id } } as never);
	return superjson.parse(await res.text());
}

/** As the adapter is to be fed: the conversation, and every page of its messages. */
async function v3Payload(headers: Headers, id: string) {
	const get = async (handler: RequestHandler, routeId: string, query = "") => {
		const res = await request(handler, routeId, { id }, headers, query);
		const text = await res.text();
		expect(res.status, text).toBe(200);
		return { text, body: JSON.parse(text) };
	};
	const conversation = await get(one.GET, "/api/v3/conversations/[id]");
	const items = [];
	const texts = [conversation.text];
	let cursor: string | null = null;
	do {
		const page = await get(
			list.GET,
			"/api/v3/conversations/[id]/messages",
			`?limit=2${cursor ? `&cursor=${cursor}` : ""}`
		);
		items.push(...page.body.items);
		texts.push(page.text);
		cursor = page.body.nextCursor;
	} while (cursor);
	return { conversation: conversation.body, messages: items, wire: texts.join("\n") };
}

async function adapted(owner: Owner, id: string): Promise<ConversationData> {
	const { conversation, messages } = await v3Payload({ cookie: owner.cookie }, id);
	return storedConversation(conversation, messages);
}

/** Where the page puts a card: after this much of the content. */
function placesACard(update: MessageUpdate): boolean {
	switch (update.type) {
		case MessageUpdateType.Tool:
			return update.subtype === MessageToolUpdateType.Call && !update.parentUuid;
		case MessageUpdateType.Elicitation:
			return update.subtype === MessageElicitationUpdateType.Request;
		case MessageUpdateType.CodeExecution:
			return update.subtype !== MessageCodeExecutionUpdateType.Resolved;
		case MessageUpdateType.Plan:
		case MessageUpdateType.SubAgent:
		case MessageUpdateType.Browse:
		case MessageUpdateType.Memory:
		case MessageUpdateType.BackgroundTask:
		case MessageUpdateType.AgentSession:
			return true;
		default:
			return false;
	}
}

/**
 * A message with what may differ taken out:
 * - records of the text's length: they only place cards, so the place of each card is compared
 *   instead (and, for the other records, not at all: nothing reads it);
 * - the records of reasoning sent beside the text: nothing draws them, and `reasoning` holds the
 *   same text, which is compared;
 * - previews of a call still being written that were stored: they are not published, and a
 *   running reply's stream sends them again;
 * - the text of a final answer: the old payload repeats the provider's text, the adapted one says
 *   what the content holds up to there, and both add nothing to what is drawn;
 * - the editing session of a hand edit: the page does not read it;
 * - the server's clock on a turn's state added at the load: it is that read's own.
 */
function comparable(message: Message) {
	let covered = 0;
	const updates: Array<[number | null, object]> = [];
	for (const update of message.updates ?? []) {
		if (update.type === MessageUpdateType.Stream) {
			covered += update.token ? update.token.length : (update.len ?? 0);
			continue;
		}
		if (
			update.type === MessageUpdateType.Reasoning &&
			update.subtype === MessageReasoningUpdateType.Stream
		) {
			continue;
		}
		if (
			update.type === MessageUpdateType.ArtifactDraft ||
			update.type === MessageUpdateType.ToolDraft
		) {
			continue;
		}
		const record = { ...update } as Record<string, unknown>;
		if (update.type === MessageUpdateType.FinalAnswer) delete record.text;
		if (update.type === MessageUpdateType.TurnState) record.serverNow = 0;
		updates.push([placesACard(update) ? covered : null, record]);
	}
	return {
		...message,
		updates,
		artifactEdits: message.artifactEdits?.map((edit) => {
			const rest = { ...edit };
			delete rest.session;
			return rest;
		}),
	};
}

/** What the page's payload says, for comparison. */
function page(data: ConversationData) {
	return {
		...data,
		messages: data.messages.map(comparable),
		// An empty list and none are read alike.
		knowledgeBases: data.knowledgeBases ?? [],
		// The server's clock at the moment of each read.
		turnState: data.turnState && { ...data.turnState, serverNow: 0 },
	};
}

function parsed(content: string) {
	const parser = new ReplyParser();
	parser.push(content);
	parser.finish();
	return parser.parts;
}

const artifactsOf = (data: ConversationData) =>
	collectArtifacts(data.messages, undefined, new Set(data.prunedArtifactVersions));

/* ---- fixtures, written as a running turn writes them ---- */

const at = new Date("2026-01-01T00:00:00Z");

const token = (text: string): MessageUpdate => ({ type: MessageUpdateType.Stream, token: text });
const call = (uuid: string, name: string, extra: object = {}): MessageUpdate =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Call,
		uuid,
		call: { name, parameters: { q: "x" } },
		...extra,
	}) as MessageUpdate;
const result = (uuid: string, name: string, outputs: object[]): MessageUpdate =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Result,
		uuid,
		result: {
			status: ToolResultStatus.Success,
			call: { name, parameters: { q: "x" } },
			outputs,
		},
	}) as MessageUpdate;
const answer = (text: string, interrupted = false): MessageUpdate => ({
	type: MessageUpdateType.FinalAnswer,
	text,
	interrupted,
});
const block = (identifier: string, type: string, title: string, content: string) =>
	`<artifact identifier="${identifier}" type="${type}" title="${title}">${content}</artifact>`;
const change = (identifier: string, from: string, to: string) =>
	`<artifact identifier="${identifier}" type="update"><old_str>${from}</old_str><new_str>${to}</new_str></artifact>`;

/** A reply as its turn stores it. */
function folded(updates: MessageUpdate[], extra: Partial<Message> = {}): Message {
	const message: Message = {
		id: "a",
		from: "assistant",
		content: "",
		createdAt: at,
		updatedAt: at,
		...extra,
	};
	const initialContent = message.content;
	const conv = { title: "Chat" };
	for (const update of updates) {
		applyUpdateToMessage(structuredClone(update), { message, conv, initialContent });
	}
	message.updates = compressUpdatesForStorage(message.updates);
	message.updatedAt = at;
	return message;
}

const user = (id: string, content: string, extra: Partial<Message> = {}): Message => ({
	id,
	from: "user",
	content,
	createdAt: at,
	updatedAt: at,
	...extra,
});

/** Messages with their places: each names its parent; the first is the root. */
function tree(entries: Array<[Message, string?]>): Message[] {
	const messages = entries.map(([message]) => ({
		...message,
		ancestors: [] as string[],
		children: [] as string[],
	}));
	const byId = new Map(messages.map((m) => [m.id, m]));
	entries.forEach(([, parentId], i) => {
		const parent = byId.get(parentId ?? "");
		if (!parent) return;
		messages[i].ancestors = [...parent.ancestors, parent.id];
		parent.children.push(messages[i].id);
	});
	return messages;
}

const system = user("s", "", { from: "system" });
const line = (...replies: Message[]): Message[] => {
	const entries: Array<[Message, string?]> = [[system]];
	let parent = "s";
	replies.forEach((reply, i) => {
		const question = user(`u${i}`, `Question ${i}`);
		entries.push([question, parent], [{ ...reply, id: `a${i}` }, question.id]);
		parent = `a${i}`;
	});
	return tree(entries);
};

interface Fixture {
	conversation: Partial<Conversation>;
	/** The content is spelled as the adapter writes it, so it must be equal to the letter. */
	respelled?: boolean;
	/** What is stored beside the conversation. */
	beside?: (conversationId: ObjectId) => Promise<unknown>;
}

const plain = () => folded([token("Hel"), token("lo."), answer("Hello.")]);

const fixtures: Record<string, () => Fixture> = {
	"a plain chat": () => ({
		conversation: {
			preprompt: "Be brief.",
			messages: line(plain()),
			webSearch: true,
			toolApprovalOverride: "manual",
			reasoningEffort: "high",
		},
	}),
	"edited and retried branches": () => ({
		conversation: {
			messages: tree([
				[system],
				[user("u1", "First"), "s"],
				[{ ...plain(), id: "a1" }, "u1"],
				[{ ...plain(), id: "a1b" }, "u1"],
				[user("u1b", "First, edited", { dictated: true }), "s"],
				[{ ...plain(), id: "a2", score: 1 }, "u1b"],
			]),
		},
	}),
	"reasoning, in the text and beside it": () => ({
		conversation: {
			messages: line(
				folded([
					token(`${THINK_OPEN}Think first.${THINK_CLOSE}Then say.`),
					call("t1", "search"),
					result("t1", "search", [{ text: "ok" }]),
					token(`${THINK_OPEN}Again.${THINK_CLOSE}Done.`),
					answer(`${THINK_OPEN}Again.${THINK_CLOSE}Done.`),
				]),
				folded([
					{
						type: MessageUpdateType.Reasoning,
						subtype: MessageReasoningUpdateType.Status,
						status: "Thinking",
					},
					{
						type: MessageUpdateType.Reasoning,
						subtype: MessageReasoningUpdateType.Stream,
						token: "Why ",
					},
					{
						type: MessageUpdateType.Reasoning,
						subtype: MessageReasoningUpdateType.Stream,
						token: "not.",
					},
					token("Because."),
					answer("Because."),
				]),
				folded([token("Old.")], { reasoning: "Kept beside, no record.", updates: undefined })
			),
		},
	}),
	"artifacts: updates, hand edits and pruned versions": () => ({
		conversation: {
			messages: line(
				folded(
					[
						token("Two files: "),
						token(block("page", "html", "A page", "<p>one</p>\n<p>b</p>")),
						token(block("run", "code", "Script", "print(1)")),
						token(" done."),
						answer("x", true),
					].slice(0, 4),
					{ oneVersionPerTurn: true }
				),
				folded([token("Changed. "), token(change("page", "one", "two"))]),
				folded([token(change("page", "two", "three")), token(" And again.")])
			),
			prunedArtifactVersions: ["a0:0", "file:notes.txt:abc", "a1:0"],
		},
		beside: (conversationId) =>
			collections.artifactEdits.insertOne({
				_id: new ObjectId(),
				conversationId,
				messageId: "a1",
				id: "edit-1",
				identifier: "page",
				content: "<p>by hand</p>",
				session: "s-1",
				beforeAssistant: true,
				at,
			}),
	}),
	"marks inside text and inside artifacts": () => ({
		conversation: {
			messages: line(
				folded([
					token("Write `<artifacts>` or </artifact> as text, a < b.\n\n"),
					token("```\n<thinking>\n```\n"),
					token(
						block("doc", "markdown", "Doc", "```html\n<artifact x>\n<old_str>\n```\nlast <\n\n")
					),
					token(` then </${"think"}> alone.`),
				]),
				folded([token('An open one: <artifact identifier="cut" type="code" title="Cut">half')])
			),
		},
	}),
	"marks as a model may write them": () => ({
		respelled: true,
		conversation: {
			messages: line(
				folded([
					token("A page:\n\n"),
					token(block("run", "code", "Script", "print(1)\n")),
					token(
						'<<artifact title="P" type="text/html" id="p">\n<<p>one</p>\n</artifact>\n\n' +
							'<artifact identifier="p" type="update">\n<old_str>one</old_str>\n<new_str>two</new_str>\n</artifact>'
					),
					token("\n\n"),
					call("t1", "search"),
					result("t1", "search", [{ text: "ok" }]),
					token("Done <artif"),
				])
			),
		},
	}),
	"messages from before updates, in a chat from before branches": () => ({
		conversation: {
			preprompt: "Old.",
			rootMessageId: undefined,
			messages: [
				user("u0", "Hi"),
				{ id: "a0", from: "assistant", content: "Hello", createdAt: at, updatedAt: at },
				user("u1", "Search"),
				{
					id: "a1",
					from: "assistant",
					content: `${THINK_OPEN}hm${THINK_CLOSE}Found it.`,
					createdAt: at,
					updatedAt: at,
					updates: [call("t1", "search"), result("t1", "search", [{ text: "ok" }])],
				},
			],
		},
	}),
	"tools with long values, bytes and replay records": () => ({
		conversation: {
			messages: line(
				folded([
					token("Looking."),
					call("t1", "search", {
						argumentsRaw: '{"q":"x"}',
						originalId: "call_1",
						reasoning: "I should look.",
						content: "Looking.",
					}),
					result("t1", "search", [
						{ text: "y".repeat(40_000) },
						{
							content: [
								{
									type: "image",
									mimeType: "image/png",
									data: Buffer.from("p".repeat(200)).toString("base64"),
								},
							],
						},
					]),
					{
						type: MessageUpdateType.Tool,
						subtype: MessageToolUpdateType.Error,
						uuid: "t2",
						message: "no",
					},
					token("Found."),
					answer("Found."),
				])
			),
		},
	}),
	"sub-agents, a plan and memory": () => ({
		conversation: {
			messages: line(
				folded([
					token("Delegating."),
					call("d1", "delegate"),
					{
						type: MessageUpdateType.SubAgent,
						uuid: "d1",
						title: "Helper",
						model: "m",
						status: "done",
						steps: [{ tool: "search", label: "searching", outcome: "ok" }],
					},
					result("d1", "delegate", [{ text: "answer" }]),
					call("p1", "update_plan"),
					{
						type: MessageUpdateType.Plan,
						uuid: "p1",
						goal: "Finish",
						steps: [{ step: "Look", status: "completed" }],
						version: 1,
					},
					{
						type: MessageUpdateType.Memory,
						uuid: "m1",
						action: "remembered",
						text: "Likes tea",
						memoryId: "x",
					},
					{
						type: MessageUpdateType.Browse,
						uuid: "b1",
						goal: "Read",
						model: "m",
						status: "done",
						steps: [{ id: 1, action: "open", state: "ok" }],
					},
					{
						type: MessageUpdateType.BackgroundTask,
						taskId: "bg",
						state: "completed",
						text: "done",
					},
					{
						type: MessageUpdateType.AgentSession,
						action: "started",
						deviceId: "d",
						workspaceId: "w",
						sessionId: "s",
						title: "Agent",
						labels: { device: "Box", workspace: "repo" },
					},
					{ type: MessageUpdateType.RouterMetadata, route: "r", model: "m2", provider: "p" },
					token("All done."),
					answer("All done."),
				])
			),
			plan: {
				goal: "Finish",
				steps: [{ step: "Look", status: "completed", label: "Look" }],
				version: 1,
				updatedAt: at,
			},
			archivedSubAgents: ["d1"],
			deletedSubAgents: ["b1"],
		},
	}),
	"approvals, asked and answered, and code runs": () => ({
		conversation: {
			messages: line(
				folded([
					token("May I?"),
					call("t1", "delete"),
					{
						type: MessageUpdateType.Elicitation,
						subtype: MessageElicitationUpdateType.Request,
						request: {
							elicitationId: "e1",
							server: "s",
							mode: "form",
							message: "Allow?",
							toolApproval: { tool: "delete", args: { path: "/tmp/x" } },
						},
						toolUuid: "t1",
					},
					{
						type: MessageUpdateType.Elicitation,
						subtype: MessageElicitationUpdateType.Resolved,
						elicitationId: "e1",
						action: "accept",
						resolution: "user",
						content: { scope: "once" },
					},
					result("t1", "delete", [{ text: "ok" }]),
					call("x1", "execute_code"),
					{
						type: MessageUpdateType.CodeExecution,
						subtype: MessageCodeExecutionUpdateType.Request,
						executionId: "x",
						code: "print(1)",
						toolUuid: "x1",
						runner: "server",
					},
					{
						type: MessageUpdateType.CodeExecution,
						subtype: MessageCodeExecutionUpdateType.Resolved,
						executionId: "x",
						outcome: { ok: true, stdout: "1", stderr: "" },
						files: [{ name: "out.csv", size: 3, sha256: "a".repeat(64) }],
					},
					token("Ran."),
					answer("Ran."),
				])
			),
		},
		beside: (conversationId) =>
			collections.codeRunFiles.insertOne({
				_id: new ObjectId(),
				conversationId,
				messageId: "a0",
				runKey: "chat:abc",
				files: [{ name: "plot.png", size: 4, sha256: "b".repeat(64) }],
				fingerprint: "b",
				createdAt: at,
			}),
	}),
	"files of each kind, one withheld": () => ({
		conversation: {
			messages: tree([
				[system],
				[
					user("u0", "See these", {
						files: [
							{ type: "hash", name: "a.png", mime: "image/png", value: "1".repeat(64), version: 2 },
							{
								type: "base64",
								name: "n.txt",
								mime: "text/plain",
								value: Buffer.from("note").toString("base64"),
							},
							{
								type: "hash",
								name: "scan.pdf",
								mime: "application/pdf",
								value: "2".repeat(64),
								extracted: { value: "3".repeat(64), pages: 2 },
								readerModel: "reader",
								readerFallback: true,
								pageImages: {
									files: [{ page: 1, value: "4".repeat(64), mime: "image/png" }],
									pageCount: 2,
									scannedTotal: 1,
									truncated: false,
								},
							},
							{
								type: "hash",
								name: "bad.docx",
								mime: "application/msword",
								value: "5".repeat(64),
								extractionError: { kind: "refused", reason: "Not this one." },
							},
							{
								type: "hash",
								name: "r.wav",
								mime: "audio/wav",
								value: "6".repeat(64),
								extracted: { value: "7".repeat(64), pages: 0 },
								audio: { durationSeconds: 12, language: "it" },
							},
							{
								type: "hash",
								name: "secret.txt",
								mime: "text/plain",
								value: "8".repeat(64),
								withheld: { rule: "PII", pipeline: "default" },
							},
						],
					}),
					"s",
				],
				[
					folded([
						{
							type: MessageUpdateType.File,
							name: "made.csv",
							sha: "9".repeat(64),
							mime: "text/csv",
						},
						token("Made it."),
						answer("Made it."),
					]),
					"u0",
				],
			]),
		},
	}),
	"a compaction and the turn's numbers": () => ({
		conversation: {
			messages: line(
				folded([
					{ type: MessageUpdateType.Compaction, status: "done", summary: "Earlier: hello." },
					token("Short."),
					{
						type: MessageUpdateType.TurnStats,
						stats: {
							model: "M",
							inputTokens: 10,
							contextTokens: 12,
							redaction: {
								applied: true,
								blocked: false,
								entities: [{ type: "PERSON", count: 1, sources: ["user"] }],
								values: [{ type: "PERSON", original: "Ada", placeholder: "<P1>" }],
							},
						},
					},
					answer("Short."),
				]),
				folded([token("x")], {
					compaction: { summary: "Sum.", at: 1, files: ["a.txt"] },
					turnTagVersion: 2,
					clientAbilities: ["python"],
				})
			),
		},
	}),
	"a stopped reply": () => ({
		conversation: {
			messages: line(
				folded([token("Half <"), token("artifact identifier"), answer("Half ", true)], {
					generationId: "g",
					materializedSeq: 3,
				})
			),
		},
	}),
	"a failed reply": () => ({
		conversation: {
			messages: line(
				folded([
					token("Sorry"),
					{
						type: MessageUpdateType.Status,
						status: MessageUpdateStatus.Error,
						message: "Quota.",
						statusCode: 429,
					},
				])
			),
		},
		beside: (conversationId) =>
			collections.turnStates.insertOne({
				_id: new ObjectId(),
				conversationId,
				messageId: "a0",
				status: "failed",
				producerId: "g",
				error: "Quota.",
				createdAt: at,
				updatedAt: at,
			}),
	}),
	"a scheduled reply": () => ({
		conversation: {
			messages: tree([
				[system],
				[user("u0", "Daily news", { origin: "schedule" }), "s"],
				[{ ...plain(), scheduledTurn: true }, "u0"],
			]),
			scheduledUnread: true,
		},
	}),
};

async function seed(fixture: Fixture) {
	const owner = await createTestUser();
	const conversation = await createTestConversation(owner.locals, {
		rootMessageId: "s",
		...fixture.conversation,
	});
	await fixture.beside?.(conversation._id);
	return { owner, id: conversation._id.toString() };
}

describe("a stored chat read through the public API", () => {
	it.each(Object.keys(fixtures))("is what the page reads today: %s", async (name) => {
		const fixture = fixtures[name]();
		const { owner, id } = await seed(fixture);
		const today = await oldPayload(owner, id);
		const read = await adapted(owner, id);

		// A chat from before branches gets a new root id at each read, today too.
		if (!fixture.conversation.rootMessageId && "rootMessageId" in fixture.conversation) {
			const rename = (data: ConversationData) => {
				const root = data.rootMessageId as string;
				const text = superjson.stringify(data).replaceAll(root, "root");
				const renamed = superjson.parse<ConversationData>(text);
				Object.assign(renamed.messages[0], { createdAt: at, updatedAt: at });
				return renamed;
			};
			expect(page(rename(read))).toEqual(page(rename(today)));
			return;
		}

		expect(artifactsOf(read)).toEqual(artifactsOf(today));
		const drawn = (m: Message) =>
			parsed(m.content).map((part) => ({ ...part, text: part.text.replace(/^\n+/, "") }));
		expect(read.messages.map(drawn)).toEqual(today.messages.map(drawn));
		if (fixture.respelled) {
			// The marks are spelled one way, and blank runs between blocks are not kept: the parts
			// and the artifacts above are what is drawn from them.
			const without = (data: ConversationData) => {
				const view = page(data);
				for (const message of view.messages) {
					Object.assign(message, { content: "", updates: message.updates.map(([, u]) => u) });
				}
				return view;
			};
			expect(without(read)).toEqual(without(today));
			return;
		}
		expect(page(read)).toEqual(page(today));
	});
});

describe("what only the web's own session is given", () => {
	it("never reaches an app, in the conversation, the messages or a stream", async () => {
		const hidden = ["9".repeat(64), "Ada", "gen-secret", "file:notes.txt:abc", "call_secret"];
		const { owner, id } = await seed({
			conversation: {
				prunedArtifactVersions: ["file:notes.txt:abc"],
				messages: line(
					folded(
						[
							token("Made."),
							call("t1", "search", { originalId: "call_secret" }),
							{
								type: MessageUpdateType.File,
								name: "made.csv",
								sha: "9".repeat(64),
								mime: "text/csv",
							},
							{
								type: MessageUpdateType.TurnStats,
								stats: {
									redaction: {
										applied: true,
										blocked: false,
										entities: [],
										values: [{ type: "PERSON", original: "Ada" }],
									},
								},
							},
						],
						{ generationId: "gen-secret" }
					)
				),
			},
		});
		const app = await appToken(owner);
		const bearer = { authorization: `Bearer ${app.token}` };
		const run = await record(owner, [
			token("Made."),
			call("t1", "search", { originalId: "call_secret" }),
			{ type: MessageUpdateType.File, name: "made.csv", sha: "9".repeat(64), mime: "text/csv" },
			{
				type: MessageUpdateType.TurnStats,
				stats: {
					redaction: {
						applied: true,
						blocked: false,
						entities: [],
						values: [{ type: "PERSON", original: "Ada" }],
					},
				},
			},
		]);

		const web = await v3Payload({ cookie: owner.cookie }, id);
		const webStream = await frames(run.owner, run.id, 0);
		const seen = await v3Payload(bearer, id);
		const appStream = await frames(owner, run.id, 0, bearer);

		for (const value of hidden.filter((v) => v !== "file:notes.txt:abc")) {
			expect(JSON.stringify(webStream) + web.wire, value).toContain(value);
		}
		expect(web.wire).toContain("file:notes.txt:abc");
		for (const wire of [seen.wire, JSON.stringify(appStream)]) {
			expect(wire).not.toContain('"web":');
			for (const value of hidden) expect(wire, value).not.toContain(value);
		}
		expect(appStream.map((f) => f.event)).toContain("turnStats");
	});
});

/* ---- live: the same recorded run through both streams ---- */

interface Frame {
	event: string;
	id?: number;
	data: Record<string, unknown>;
}

function parseSse(text: string): Frame[] {
	return text.split("\n\n").flatMap((chunk) => {
		const field = (name: string) =>
			chunk
				.split("\n")
				.find((l) => l.startsWith(`${name}: `))
				?.slice(name.length + 2);
		const data = field("data");
		const event = field("event");
		if (!data || !event) return [];
		const id = field("id");
		return [{ event, ...(id ? { id: Number(id) } : {}), data: JSON.parse(data) }];
	});
}

interface Run {
	owner: Owner;
	id: string;
	/** The events as the turn logged them. */
	log: MessageUpdate[];
}

/** A turn's log, as its producer writes it: one event per update. */
async function record(existing: Owner | undefined, updates: MessageUpdate[]): Promise<Run> {
	const owner = existing ?? (await createTestUser());
	const conversation = await createTestConversation(owner.locals, {
		rootMessageId: "s",
		messages: tree([[system], [user("u", "Go"), "s"], [folded([], { generationId: "g" }), "u"]]),
	});
	const message = folded([], { generationId: "g" });
	const conv = { title: "Chat" };
	const log = updates.map((update) => {
		const event = structuredClone(update);
		applyUpdateToMessage(event, { message, conv, initialContent: "" });
		return event;
	});
	await collections.generationEvents.insertMany(
		log.map((event, i) => ({
			_id: new ObjectId(),
			generationId: "g",
			conversationId: conversation._id,
			messageId: "a",
			seq: i + 1,
			event,
			createdAt: new Date(at.getTime() + i),
		}))
	);
	await collections.generations.insertOne({
		_id: new ObjectId(),
		generationId: "g",
		conversationId: conversation._id,
		messageId: "a",
		initialContentLength: 0,
		status: "completed",
		seq: log.length,
		lastHeartbeatAt: at,
		startedAt: at,
		createdAt: at,
		updatedAt: at,
	});
	return { owner, id: conversation._id.toString(), log };
}

/** Stores the reply as it was after `count` events, its turn still running. */
async function rewindTo(run: Run, count: number) {
	const message = folded(run.log.slice(0, count), { generationId: "g" });
	await collections.conversations.updateOne(
		{ _id: new ObjectId(run.id), "messages.id": "a" },
		{
			$set: {
				"messages.$.content": message.content,
				"messages.$.updates": message.updates ?? [],
				"messages.$.materializedSeq": count,
				...(message.reasoning ? { "messages.$.reasoning": message.reasoning } : {}),
				...(message.files ? { "messages.$.files": message.files } : {}),
				...(message.stats ? { "messages.$.stats": message.stats } : {}),
			},
			$unset: {
				...(message.reasoning ? {} : { "messages.$.reasoning": "" }),
				...(message.files ? {} : { "messages.$.files": "" }),
				...(message.stats ? {} : { "messages.$.stats": "" }),
			},
		}
	);
}

const running = (status: "running" | "completed") =>
	collections.generations.updateMany({}, { $set: { status, lastHeartbeatAt: new Date() } });

async function frames(
	owner: Owner,
	id: string,
	after: number,
	headers: Headers = { cookie: owner.cookie }
): Promise<Frame[]> {
	const res = await request(
		events.GET,
		"/api/v3/conversations/[id]/messages/[messageId]/events",
		{ id, messageId: "a" },
		headers,
		`?after=${after}`
	);
	expect(res.status).toBe(200);
	return parseSse(await res.text());
}

async function todaysUpdates(run: Run, after: number): Promise<MessageUpdate[]> {
	const res = await request(
		oldStream.GET as unknown as RequestHandler,
		"/conversation/[id]/stream",
		{ id: run.id },
		{ cookie: run.owner.cookie },
		`?messageId=a&fromSeq=${after}`
	);
	expect(res.status).toBe(200);
	return parseSse(await res.text())
		.filter((f) => f.event === "update")
		.map((f) => f.data as unknown as MessageUpdate);
}

async function consume(message: Message, updates: MessageUpdate[]) {
	await consumeMessageUpdates(
		(async function* () {
			yield* structuredClone(updates);
		})(),
		message,
		{
			streamingMode: "raw",
			maxUpdateTime: 0,
			isAborted: () => false,
			onAbort: () => {},
			onStreamStart: () => {},
			onTitle: () => {},
			onError: () => {},
		}
	);
}

const through = (live: ReturnType<typeof liveReply>, stream: Frame[]) =>
	stream.flatMap((f) => live.push(f.event, f.data, f.id).map((u) => u.update));

/**
 * A reply a stream has built, for comparison. Also left out: the time a record was stored, which
 * a stream does not give the message, and the marks of a stored record (the reply's place in its
 * turn), which the page reads again from the next load.
 */
function built(message: Message) {
	const view = comparable(message) as Record<string, unknown>;
	for (const key of ["updatedAt", "materializedSeq", "ancestors", "children"]) delete view[key];
	return view;
}

/**
 * A message of a running reply as the adapter has it: a tag that is only half there is not in the
 * parts yet, so it is left out until the rest arrives.
 */
function withoutHalfTags(message: Message): Message {
	const parser = new ReplyParser();
	parser.push(message.content);
	const written = parser.parts.map((part) => {
		const { kind, artifact, ...rest } = part;
		return writePart({ type: kind, ...artifact, ...rest } as WritablePart);
	});
	return { ...message, content: written.join("") };
}

/** Both pages load the reply as it was after `count` events, then follow it to its end. */
async function followFrom(run: Run, count: number) {
	await rewindTo(run, count);
	await running("running");
	const today = (await oldPayload(run.owner, run.id)).messages.at(-1) as Message;
	const read = (await adapted(run.owner, run.id)).messages.at(-1) as Message;
	await running("completed");
	const before = {
		today: built(withoutHalfTags(today)),
		read: built(read),
		content: read.content,
	};
	await consume(today, await todaysUpdates(run, count));
	await consume(read, through(liveReply(read), await frames(run.owner, run.id, count)));
	return { today, read, before };
}

/** A run with a part of every kind, cut into small events. */
function richRun(): MessageUpdate[] {
	const pieces = (text: string, size = 7) =>
		text.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))?.map(token) ?? [];
	return [
		{ type: MessageUpdateType.Status, status: MessageUpdateStatus.Started },
		{
			type: MessageUpdateType.Reasoning,
			subtype: MessageReasoningUpdateType.Stream,
			token: "Beside ",
		},
		{
			type: MessageUpdateType.Reasoning,
			subtype: MessageReasoningUpdateType.Stream,
			token: "the text.",
		},
		...pieces(`${THINK_OPEN}Inside the text.${THINK_CLOSE}Here is a page: `, 5),
		...pieces('<artifact identifier="p" type="html" title="Page">', 20),
		...pieces("<p>one</p>\n<p>two</p>"),
		token("</artifact>"),
		call("t1", "search", { argumentsRaw: '{"q":"x"}' }),
		result("t1", "search", [{ text: "z".repeat(20_000) }]),
		...pieces("Now a change. "),
		...pieces('<artifact identifier="p" type="update"><old_str>one</old_str>', 30),
		token("<new_str>1</new_str></artifact>"),
		{
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: { elicitationId: "e1", server: "s", mode: "form", message: "Go on?" },
		},
		{
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Resolved,
			elicitationId: "e1",
			action: "accept",
			resolution: "user",
		},
		{ type: MessageUpdateType.Compaction, status: "done", summary: "So far." },
		{ type: MessageUpdateType.File, name: "made.csv", sha: "9".repeat(64), mime: "text/csv" },
		{
			type: MessageUpdateType.SubAgent,
			uuid: "d1",
			title: "Helper",
			model: "m",
			status: "running",
			steps: [],
		},
		{
			type: MessageUpdateType.SubAgent,
			uuid: "d1",
			title: "Helper",
			model: "m",
			status: "done",
			steps: [],
		},
		...pieces("The end, a < b."),
		{
			type: MessageUpdateType.TurnStats,
			stats: {
				outputTokens: 5,
				redaction: {
					applied: true,
					blocked: false,
					entities: [],
					values: [{ type: "PERSON", original: "Ada" }],
				},
			},
		},
		{ type: MessageUpdateType.Title, title: "A title" },
		answer("The end, a < b."),
	];
}

const runs: Record<string, () => MessageUpdate[]> = {
	"a final answer that replaces the text": () => [
		token("draft "),
		token("words <artifact identifier=x>abc"),
		answer("Another answer"),
	],
	"a stop inside an artifact, cut back to what was seen": () => [
		token('Text <artifact identifier="x" type="code" title="X">abc'),
		token("def"),
		answer('Text <artifact identifier="x" type="code" title="X">ab', true),
	],
};

/** What the reply's open part is, in a message loaded mid-run. */
function openKind(content: string, reasoning: boolean) {
	const parser = new ReplyParser();
	parser.push(content);
	const last = parser.parts.at(-1);
	if (!last) return reasoning ? "reasoning beside the text" : "nothing";
	if (last.ended) return "between parts";
	return last.artifact ? `artifact ${last.artifact.operation}` : last.kind;
}

describe("a reply followed through the public API", () => {
	it("ends as today's after loading at any event of a rich run", async () => {
		const run = await record(undefined, richRun());
		const kinds = new Set<string>();
		for (let count = 0; count <= run.log.length; count++) {
			const { today, read, before } = await followFrom(run, count);
			expect(before.read, `loaded at ${count}`).toEqual(before.today);
			expect(built(read), `followed from ${count}`).toEqual(built(today));
			expect(today.content).toContain("The end, a < b.");
			expect(today.updates?.filter(placesACard).map((u) => u.type)).toEqual(
				expect.arrayContaining(["tool", "elicitation", "subAgent"])
			);
			kinds.add(openKind(before.content, Boolean(read.reasoning)));
		}
		expect([...kinds]).toEqual(
			expect.arrayContaining(["reasoning", "text", "artifact create", "artifact update"])
		);
	}, 180_000);

	it.each(Object.keys(runs))("ends as today's: %s", async (name) => {
		const run = await record(undefined, runs[name]());
		for (let count = 0; count <= run.log.length; count++) {
			const { today, read } = await followFrom(run, count);
			expect(built(read), `followed from ${count}`).toEqual(built(today));
		}
	});

	it("ends the same after a connection cut at any frame", async () => {
		const run = await record(undefined, richRun());
		await rewindTo(run, 0);
		await running("running");
		const start = (await adapted(run.owner, run.id)).messages.at(-1) as Message;
		await running("completed");
		const all = await frames(run.owner, run.id, 0);
		const whole = structuredClone(start);
		await consume(whole, through(liveReply(whole), all));

		for (let cut = 0; cut < all.length; cut++) {
			const message = structuredClone(start);
			const live = liveReply(message);
			const first = all.slice(0, cut);
			await consume(message, through(live, first));
			const last = first.findLast((f) => f.id !== undefined)?.id ?? 0;
			// The connection comes back to the same reader, or the page attaches a new one.
			const reader = cut % 2 ? live : liveReply(message);
			await consume(message, through(reader, await frames(run.owner, run.id, last)));
			expect(built(message), `cut after ${cut} frames`).toEqual(built(whole));
		}
	}, 180_000);
});
