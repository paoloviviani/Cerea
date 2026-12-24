import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId } from "mongodb";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Conversation } from "#lib/types/Conversation.ts";

type Model = { id: string; name: string; supportsReasoning: boolean; unlisted?: boolean };

/** What one title request reached a model with. */
type Sent = {
	modelId: string;
	messages: { content: string }[];
	preprompt: string;
	generateSettings: { max_tokens: number };
	reasoningEffort: string;
};

const mocks = vi.hoisted(() => ({
	/** Stands for the model: gets the request, answers with the text. */
	complete: vi.fn<(sent: unknown) => string>(),
	gatewayFetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
	config: {
		LLM_SUMMARIZATION: "true",
		TASK_MODEL: "",
		OPENAI_BASE_URL: "http://gateway.test/v1",
	} as Record<string, string | undefined> & {
		getSaved?: (k: string) => string | undefined;
	},
	saved: undefined as string | undefined,
	catalogue: [] as unknown[],
}));
mocks.config.getSaved = () => mocks.saved;

/** A catalogue model that records what it is asked to do. */
function model(id: string, supportsReasoning = false, extra: Partial<Model> = {}) {
	return {
		id,
		name: id,
		supportsReasoning,
		...extra,
		getEndpoint: async () => async (args: object) => {
			const text = mocks.complete({ ...args, modelId: id });
			return (async function* () {
				yield { generated_text: text, token: { text: "" } };
			})();
		},
	};
}

const SHARED = [model("test-model"), model("reasoner", true), model("plain")];

vi.mock("#lib/server/models.ts", () => ({
	get models() {
		return mocks.catalogue;
	},
	get taskModel() {
		return mocks.catalogue[0];
	},
	defaultModel: undefined,
	ensureModelsFresh: async () => mocks.catalogue,
	buildByokModels: async (json: { data: { id: string; byok?: boolean }[] }) =>
		json.data.filter((m) => m.byok).map((m) => model(m.id)),
}));
vi.mock("#lib/server/config.ts", () => ({ config: mocks.config }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("#lib/server/gatewayFetch.ts", () => ({
	gatewayFetch: mocks.gatewayFetch,
	pystinoRequestIdOf: () => ({}),
}));
vi.mock("#lib/server/hiddenModels.ts", () => ({
	isUnlistedForUsers: (m: Model) => !!m.unlisted,
}));
vi.mock("#lib/server/auth.ts", () => ({ authCondition: () => ({}) }));
vi.mock("#lib/server/settingsStore.ts", () => ({
	findSettings: async () => ({ billingOrganization: "stored-account" }),
}));

const { generateTitleForConversation, regenerateTitle } = await import("./title");

/** What each title request reached a model with, in order. */
const sent = () => mocks.complete.mock.calls.map((c) => c[0] as Sent);

/** The model answers every request with `text`. */
function endpointReturning(text: string) {
	mocks.complete.mockImplementation(() => text);
}

function newConversation(content: string, extra: Partial<Conversation> = {}): Conversation {
	return {
		_id: new ObjectId(),
		title: "New Chat",
		model: "test-model",
		messages: [{ id: "1" as Conversation["messages"][number]["id"], from: "user", content }],
		...extra,
	} as unknown as Conversation;
}

async function collect(
	conv: Conversation,
	opts: { afterReply?: Promise<unknown>; locals?: App.Locals } = {}
) {
	const out: { title: string; source?: string; attempts?: number }[] = [];
	for await (const u of generateTitleForConversation(conv, opts.locals, opts)) {
		if (u.type === MessageUpdateType.Title) out.push(u);
	}
	return out;
}

/** The model answers from a script, one entry per call. */
function endpointScript(...answers: string[]) {
	let n = 0;
	mocks.complete.mockImplementation(() => answers[Math.min(n++, answers.length - 1)] ?? "");
}

async function titleFor(generated: string, userMessage = "how do I reverse a string in Python?") {
	endpointReturning(generated);
	const updates = [];
	for await (const u of generateTitleForConversation(newConversation(userMessage), undefined)) {
		updates.push(u);
	}
	const titleUpdate = updates.find((u) => u.type === MessageUpdateType.Title);
	return titleUpdate && "title" in titleUpdate ? titleUpdate.title : undefined;
}

function reset() {
	vi.clearAllMocks();
	mocks.config.LLM_SUMMARIZATION = "true";
	mocks.config.TASK_MODEL = "";
	mocks.saved = undefined;
	mocks.catalogue = SHARED;
}

describe("generateTitleForConversation", () => {
	beforeEach(reset);

	it("uses the model's title when it returns plain text", async () => {
		expect(await titleFor("Python string reversal")).toBe("Python string reversal");
	});

	it("drops a complete reasoning block and keeps the title after it", async () => {
		expect(await titleFor("<think>The user wants Python help.</think>Python string reversal")).toBe(
			"Python string reversal"
		);
	});

	it("falls back to a trimmed first sentence, never the reasoning trace", async () => {
		const title = await titleFor("<think>We need to produce a title. The user is asking");
		expect(title).not.toContain("We need to produce a title");
		expect(title).toBe("how do I reverse a string…");
	});

	it("marks a model title, and a fallback so a later turn may retry", async () => {
		endpointScript("Python string reversal");
		expect(await collect(newConversation("x"))).toEqual([
			expect.objectContaining({ title: "Python string reversal", source: "model", attempts: 1 }),
		]);
		endpointScript("");
		expect(await collect(newConversation("Cosa puoi fare per me?"))).toEqual([
			expect.objectContaining({ title: "Cosa puoi fare per me?", source: "fallback", attempts: 1 }),
		]);
	});

	it("answers a reasoning-only result with one larger budget, then falls back", async () => {
		endpointScript("<think>still thinking", "Python string reversal");
		const [update] = await collect(newConversation("how do I reverse a string in Python?"));
		expect(update).toMatchObject({ title: "Python string reversal", source: "model" });
		expect(sent().map((s) => s.generateSettings.max_tokens)).toEqual([64, 512]);
		expect(sent()[0]?.reasoningEffort).toBe("low");
	});

	it("retries once the first reply is complete, showing the model the start of it", async () => {
		endpointScript("", "", "Giorni lavorativi in Italia");
		const conv = newConversation("Quanti giorni lavorativi ci sono in un anno in Italia");
		let finish!: () => void;
		const afterReply = new Promise<void>((r) => (finish = r));
		const done = collect(conv, { afterReply });
		await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalledTimes(2));
		// The first attempt (two token budgets) has fallen back; the reply is not in yet.
		conv.messages.push({
			id: "2",
			from: "assistant",
			content: "In Italia i giorni lavorativi sono circa 250 all'anno.",
		} as never);
		finish();
		const updates = await done;
		expect(updates.map((u) => [u.source, u.attempts])).toEqual([
			["fallback", 1],
			["model", 2],
		]);
		expect(updates[1]?.title).toBe("Giorni lavorativi in Italia");
		expect(sent().at(-1)?.messages[0]?.content).toContain("circa 250");
	});

	it("tries again on a later turn while the title is a fallback, up to three times", async () => {
		endpointScript("Python string reversal");
		const reply = { id: "2", from: "assistant", content: "Use slicing." } as never;
		const conv = newConversation("how do I reverse a string in Python?", {
			title: "how do I reverse a string…",
			titleSource: "fallback",
			titleAttempts: 2,
		});
		conv.messages.push(reply);
		expect(await collect(conv)).toEqual([
			expect.objectContaining({ title: "Python string reversal", source: "model", attempts: 3 }),
		]);

		mocks.complete.mockClear();
		const spent = newConversation("x", { title: "x", titleSource: "fallback", titleAttempts: 3 });
		expect(await collect(spent)).toEqual([]);
		expect(mocks.complete).not.toHaveBeenCalled();
	});

	it("keeps the shown title when a retry also fails", async () => {
		endpointScript("");
		const conv = newConversation("hello there", {
			title: "hello there",
			titleSource: "fallback",
			titleAttempts: 1,
		});
		expect(await collect(conv)).toEqual([
			expect.objectContaining({ title: "hello there", source: "fallback", attempts: 2 }),
		]);
	});

	it("never touches a title the user typed, nor a model title", async () => {
		endpointScript("Something else");
		expect(
			await collect(newConversation("x", { title: "My rename", titleSource: "user" }))
		).toEqual([]);
		expect(await collect(newConversation("x", { title: "Named", titleSource: "model" }))).toEqual(
			[]
		);
		expect(await collect(newConversation("x", { title: "Old chat but not New Chat" }))).toEqual([]);
		expect(mocks.complete).not.toHaveBeenCalled();
	});

	it("uses the administrator's model, then TASK_MODEL, for titles", async () => {
		endpointScript("A title");
		mocks.config.TASK_MODEL = "test-model";
		mocks.saved = "plain";
		await collect(newConversation("hello", { model: "reasoner" }));
		mocks.saved = undefined;
		await collect(newConversation("hello", { model: "reasoner" }));
		expect(sent().map((s) => s.modelId)).toEqual(["plain", "test-model"]);
	});

	it("automatic prefers a non-reasoning model over a reasoning conversation model", async () => {
		endpointScript("A title");
		await collect(newConversation("hello", { model: "reasoner" }));
		await collect(newConversation("hello", { model: "plain" }));
		expect(sent().map((s) => s.modelId)).toEqual(["test-model", "plain"]);
	});

	it("asks for the user's language", async () => {
		await titleFor("x");
		expect(sent()[0]?.preprompt).toContain("language of the user's message");
	});

	it("makes no model call when summarization is off", async () => {
		mocks.config.LLM_SUMMARIZATION = "false";
		expect(await collect(newConversation("Cosa puoi fare per me?"))).toEqual([
			expect.objectContaining({ title: "Cosa puoi fare per me?" }),
		]);
		expect(mocks.complete).not.toHaveBeenCalled();
	});
});

describe("regenerateTitle", () => {
	beforeEach(reset);

	it("never replaces a title the user typed, and does not call the model", async () => {
		endpointScript("Something else");
		const result = await regenerateTitle(
			newConversation("x", { title: "My rename", titleSource: "user" }),
			undefined
		);
		expect(result).toEqual({ ok: false, reason: "user-title" });
		expect(mocks.complete).not.toHaveBeenCalled();
	});

	it("replaces a model's or a fallback's title, showing the model the start of the reply", async () => {
		endpointScript("Better title");
		const conv = newConversation("reverse a string", {
			title: "reverse a string",
			titleSource: "model",
		});
		conv.messages.push({
			id: "2" as Conversation["messages"][number]["id"],
			from: "assistant",
			content: "Use slicing: s[::-1].",
		} as Conversation["messages"][number]);
		expect(await regenerateTitle(conv, undefined)).toEqual({ ok: true, title: "Better title" });
		const prompt = JSON.stringify(sent()[0]);
		expect(prompt).toContain("s[::-1]");

		endpointScript("Another");
		const fallback = newConversation("hi", {
			title: "hi",
			titleSource: "fallback",
			titleAttempts: 3,
		});
		expect(await regenerateTitle(fallback, undefined)).toEqual({ ok: true, title: "Another" });
	});

	it("says it could not, and keeps the title, when the model gives nothing or summarising is off", async () => {
		endpointScript("");
		expect(await regenerateTitle(newConversation("x", { title: "x" }), undefined)).toEqual({
			ok: false,
			reason: "unavailable",
		});
		mocks.config.LLM_SUMMARIZATION = "false";
		endpointScript("A title");
		expect(await regenerateTitle(newConversation("x", { title: "x" }), undefined)).toEqual({
			ok: false,
			reason: "unavailable",
		});
	});

	it("needs a first message to title", async () => {
		const conv = newConversation("x");
		conv.messages = [];
		expect(await regenerateTitle(conv, undefined)).toEqual({ ok: false, reason: "no-messages" });
	});
});

describe("the models a title may run on", () => {
	beforeEach(() => {
		reset();
		endpointReturning("A title");
	});

	/** The gateway lists these for the caller; an id starting `my/` is their own model. */
	function lists(...ids: string[]) {
		mocks.gatewayFetch.mockImplementation(async () =>
			Response.json({ data: ids.map((id) => ({ id, byok: id.startsWith("my/") })) })
		);
	}

	const user = (billingOrganization?: string) =>
		({ token: "user-token", sessionId: "s", billingOrganization }) as unknown as App.Locals;

	async function titledBy(conversationModel: string, locals = user()) {
		mocks.complete.mockClear();
		const conv = newConversation("hello", { model: conversationModel });
		await regenerateTitle(conv, locals);
		return sent().map((s) => s.modelId);
	}

	it("skips a model the user is not granted", async () => {
		lists("reasoner", "plain");
		expect(await titledBy("reasoner")).toEqual(["plain"]);
	});

	it("skips an administrator's choice and a TASK_MODEL the user is not granted", async () => {
		lists("reasoner", "plain");
		mocks.saved = "test-model";
		mocks.config.TASK_MODEL = "test-model";
		expect(await titledBy("reasoner")).toEqual(["plain"]);
	});

	it("still uses a granted model that is hidden from the picker", async () => {
		mocks.catalogue = [...SHARED, model("aside", false, { unlisted: true })];
		lists("plain", "aside");
		expect(await titledBy("plain")).toEqual(["aside"]);
	});

	it("uses the shared catalogue when the gateway cannot be asked", async () => {
		mocks.gatewayFetch.mockRejectedValue(new Error("down"));
		expect(await titledBy("reasoner")).toEqual(["test-model"]);
	});

	it("keeps to the conversation's model when the list is refused", async () => {
		mocks.gatewayFetch.mockResolvedValue(new Response("{}", { status: 403 }));
		mocks.saved = "plain";
		mocks.config.TASK_MODEL = "test-model";
		expect(await titledBy("reasoner")).toEqual(["reasoner"]);
	});

	it("asks under the account the title is sent with, not the stored one", async () => {
		lists("plain");
		await titledBy("plain", user("turn-account"));
		await titledBy("plain");
		const billed = mocks.gatewayFetch.mock.calls.map(
			(c) => (c[1]?.headers as Record<string, string>)["x-bill-to"]
		);
		expect(billed).toEqual(["turn-account", undefined]);
	});

	it("titles a chat on the user's own model with that model", async () => {
		lists("reasoner", "my/own");
		expect(await titledBy("my/own")).toEqual(["my/own"]);
	});

	it("never sends another chat's title to the user's own model", async () => {
		lists("reasoner", "my/own");
		expect(await titledBy("reasoner")).toEqual(["reasoner"]);
	});

	it("sends nothing for an own model that cannot be found", async () => {
		mocks.gatewayFetch.mockRejectedValue(new Error("down"));
		expect(await titledBy("my/own")).toEqual([]);
	});

	it("uses the administrator's choice for an own model that cannot be found", async () => {
		mocks.gatewayFetch.mockRejectedValue(new Error("down"));
		mocks.saved = "plain";
		mocks.config.TASK_MODEL = "test-model";
		expect(await titledBy("my/own")).toEqual(["plain"]);
	});

	it("keeps the fallback title when choosing the model fails", async () => {
		mocks.gatewayFetch.mockImplementation(async () => Response.json({ data: {} }));
		const conv = newConversation("Cosa puoi fare per me?", { model: "plain" });
		expect(await collect(conv, { locals: user() })).toEqual([
			expect.objectContaining({ title: "Cosa puoi fare per me?", source: "fallback" }),
		]);
		expect(await regenerateTitle(conv, user())).toEqual({ ok: false, reason: "unavailable" });
		expect(mocks.complete).not.toHaveBeenCalled();
	});

	it("asks for the list once for both token budgets", async () => {
		lists("plain");
		endpointScript("<think>still thinking", "A title");
		expect(await titledBy("plain")).toEqual(["plain", "plain"]);
		expect(mocks.gatewayFetch).toHaveBeenCalledTimes(1);
	});
});
