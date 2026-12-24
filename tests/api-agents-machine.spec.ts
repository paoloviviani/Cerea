/**
 * The public API's agent calls against a real galopin and opencode, as a native app makes them
 * (ADR 0169): only the LLM and the identity provider are stubbed. Every JSON answer and stream event
 * is held against `docs/api/openapi-v3.json`, and a session is followed by the documented rules
 * (`docs/dev/public-api-agent-timeline.md`).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

import { E2E_DB_NAME, expect, test, type ScenarioScript } from "./fixtures.ts";
import { MACHINE_MODEL, opencodeAvailable, startMachine, type Machine } from "./machineHarness.ts";
import { NativeClient } from "./native-client.ts";
import { faults, type OpenApi } from "./openapiContract.ts";
import { decide, startSecondApp, toConsent, type SecondApp } from "./secondApp.ts";

test.skip(({ browserName }) => browserName !== "chromium", "one browser is enough for this flow");
test.skip(!opencodeAvailable(), "needs the opencode binary on PATH");

const contract = JSON.parse(
	readFileSync(fileURLToPath(new URL("../docs/api/openapi-v3.json", import.meta.url)), "utf8")
) as OpenApi;

let second: SecondApp;
let client: NativeClient;
let machine: Machine | undefined;

test.beforeAll(async () => {
	second = await startSecondApp({
		dbName: `${E2E_DB_NAME}-machine`,
		cookieName: "agents-machine-e2e",
		scopes: "openid profile email offline_access",
	});
});

// eslint-disable-next-line no-empty-pattern
test.afterAll(async ({}, testInfo) => {
	if (machine && testInfo.status !== testInfo.expectedStatus) {
		await testInfo.attach("galopin.log", { body: machine.logs(), contentType: "text/plain" });
	}
	await machine?.stop();
	await second?.stop();
});

// ── Calls ─────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

/** One call, its answer checked against the contract. A GET and a DELETE send `input` as the query. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function send(method: string, path: string, input: Json = {}): Promise<[number, any]> {
	const inQuery = method === "GET" || method === "DELETE";
	const query = new URLSearchParams(input as Record<string, string>);
	const response = await client.api(inQuery ? `${path}?${query}` : path, {
		method,
		...(inQuery
			? {}
			: { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
	});
	const text = await response.text();
	const body = text ? JSON.parse(text) : undefined;
	const described =
		contract.paths[`/api/v3${path}`]?.[method.toLowerCase()]?.responses[response.status];
	expect(described, `the contract has ${response.status} for ${method} ${path}`).toBeDefined();
	const type = response.headers.get("content-type")?.split(";")[0] ?? "";
	const schema = described?.content?.[type]?.schema;
	if (text) {
		expect(schema, `the contract describes ${type} of ${method} ${path}`).toBeDefined();
		if (schema) expect(faults(body, schema, contract, path)).toEqual([]);
	}
	return [response.status, body];
}

/** A call that succeeds: what it answered. */
async function api(method: string, path: string, input: Json = {}) {
	const [status, body] = await send(method, path, input);
	expect(status, `${method} ${path}: ${JSON.stringify(body)}`).toBeLessThan(300);
	return body;
}

// ── Streams ───────────────────────────────────────────────────────────────────

interface Sent {
	event: string;
	id?: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	data: any;
}

/** A stream of server-sent events, each held against the contract as it arrives. */
async function listen(
	path: string,
	schemas: string,
	onEvent: (sent: Sent) => void,
	lastEventId?: string
) {
	const abort = new AbortController();
	const response = await client.api(path, {
		signal: abort.signal,
		headers: lastEventId ? { "last-event-id": lastEventId } : {},
	});
	if (response.status !== 200 || !response.body) {
		throw new Error(`${path}: ${response.status} ${await response.text()}`);
	}
	const reader = response.body.getReader();
	const wrong: string[] = [];
	let ended = false;
	const done = (async () => {
		const decoder = new TextDecoder();
		let text = "";
		for (;;) {
			const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
			if (chunk.done) break;
			text += decoder.decode(chunk.value, { stream: true });
			const frames = text.split("\n\n");
			text = frames.pop() ?? "";
			for (const frame of frames) {
				const field = (name: string) =>
					frame
						.split("\n")
						.filter((line) => line.startsWith(`${name}:`))
						.map((line) => line.slice(name.length + 1).replace(/^ /, ""));
				const data = field("data").join("");
				if (!data) continue;
				const [event] = field("event");
				// `pad` only fills the frame, and a client ignores it.
				const rest = JSON.parse(data);
				delete rest.pad;
				const schema = contract.components?.schemas?.[`${schemas}_${event}`];
				if (schema) wrong.push(...faults(rest, schema, contract, event));
				else wrong.push(`${event}: not in the contract`);
				onEvent({ event, id: field("id")[0], data: rest });
			}
		}
		ended = true;
	})();
	return {
		ended: () => ended,
		async close() {
			abort.abort();
			await done;
			expect(wrong).toEqual([]);
		},
	};
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Item = any;

/** A session as an app holds it, over as many connections as it takes. */
class Followed {
	messages: Item[] = [];
	approvals: Item[] = [];
	state = "";
	lastId?: string;
	resets = 0;
	caughtUp = 0;
	private stream?: Awaited<ReturnType<typeof listen>>;

	constructor(readonly of: { computerId: string; agentId: string }) {}

	async open() {
		this.caughtUp = 0;
		this.resets = 0;
		this.stream = await listen(
			`/agents/events?${new URLSearchParams(this.of)}`,
			"Event_streamAgentEvents",
			(sent) => this.apply(sent),
			this.lastId
		);
		await expect.poll(() => this.caughtUp > 0 || this.ended, { timeout: 90_000 }).toBe(true);
	}

	get ended() {
		return this.stream?.ended() ?? true;
	}

	async close() {
		await this.stream?.close();
	}

	text(role = "assistant") {
		return this.messages
			.filter((m) => m.role === role)
			.map((m) => m.parts.map((p: Item) => p.text ?? "").join(""))
			.join("\n");
	}

	/** The turn is over and `text` is in an answer. */
	async answered(text: string) {
		await expect
			.poll(() => this.text().includes(text) && this.state !== "running", { timeout: 60_000 })
			.toBe(true);
	}

	/** What is followed is what a fresh load gives. A page keeps no record of approvals. */
	async matchesTheTranscript() {
		const bare = (messages: Item[]) =>
			messages.map((m) => ({
				...m,
				updates: m.updates.filter((u: Item) => u.type !== "approval"),
			}));
		await expect(async () => {
			const page = await api("GET", "/agents/messages", this.of);
			expect(bare(this.messages)).toEqual(bare(page.items));
		}).toPass({ timeout: 15_000 });
	}

	private apply({ event, id, data }: Sent) {
		if (id) this.lastId = id;
		const message = this.messages.find((m) => m.id === data.messageId);
		const part = () => message.parts.find((p: Item) => p.id === data.id);
		// An update replaces the one with its type, subtype and id, keeping its place.
		const put = (holder: Item) => {
			const update = { ...data };
			delete update.messageId;
			const at = holder.updates.findIndex(
				(u: Item) => u.type === update.type && u.subtype === update.subtype && u.id === update.id
			);
			if (at < 0) holder.updates.push(update);
			else holder.updates[at] = { ...update, afterPart: holder.updates[at].afterPart };
		};
		switch (event) {
			case "reset":
				this.messages = [];
				this.approvals = [];
				this.resets++;
				break;
			case "message": {
				const at = this.messages.findIndex((m) => m.id === data.message.id);
				if (at < 0) this.messages.push(data.message);
				else this.messages[at] = data.message;
				break;
			}
			case "partReset":
				message.parts.length = data.from;
				break;
			case "partStart":
				message.parts[data.index] = { ...data.part };
				break;
			case "partDelta":
				part().text = (part().text ?? "") + data.text;
				break;
			case "partEdit":
				(part().edits ??= []).push(data.edit);
				break;
			case "partEnd":
				Object.assign(part(), {
					complete: data.complete,
					...(data.edits ? { edits: data.edits } : {}),
				});
				break;
			case "tool":
			case "plan":
			case "backgroundTask":
			case "compaction":
			case "turnState":
				put(message);
				break;
			case "approval": {
				const holder =
					this.messages.find((m) =>
						m.updates.some((u: Item) => u.type === "approval" && u.id === data.id)
					) ?? message;
				if (holder) put(holder);
				else this.approvals.push(data);
				break;
			}
			case "state":
				this.state = data.state;
				break;
			case "caughtUp":
				this.caughtUp++;
				break;
		}
	}
}

// ── The flow ──────────────────────────────────────────────────────────────────

/** A reply slow enough to cut in two: `tok0 ` to `tok<n-1> `. */
const long = (n: number): ScenarioScript => ({
	content: Array.from({ length: n }, (_, i) => `tok${i} `),
	chunkDelayMs: 60,
	finishReason: "stop",
});

/** Types `input` into a terminal and answers the exit code the socket reports. */
async function runInTerminal(computerId: string, terminalId: string, input: string) {
	const { ticket } = await api("POST", "/terminals/ticket", { computerId, terminalId });
	const socket = new WebSocket(
		`${second.server.replace(/^http/, "ws")}/api/v3/terminals/connect?ticket=${ticket}`
	);
	try {
		return await new Promise<number>((resolve, reject) => {
			socket.on("error", reject);
			socket.on("close", (code) => reject(new Error(`the terminal closed: ${code}`)));
			socket.on("open", () => {
				socket.send(JSON.stringify({ t: "resize", cols: 80, rows: 24, claim: true }));
				// Kind 2 (input), a channel id of one byte, offset 0, the bytes.
				socket.send(
					Buffer.concat([
						Buffer.from([2, 1]),
						Buffer.from("b"),
						Buffer.alloc(8),
						Buffer.from(input),
					])
				);
			});
			socket.on("message", (data, binary) => {
				if (binary) return;
				const message = JSON.parse(String(data));
				if (message.t === "exit") resolve(message.code);
			});
		});
	} finally {
		socket.close();
	}
}

test("an app runs a coding session on a real computer", async ({ browser, mockOpenAI }) => {
	test.setTimeout(300_000);
	const say = (scenario: ScenarioScript) => mockOpenAI.setDefaultScenario(scenario);

	// ── Sign in ──────────────────────────────────────────────────────────────
	const sub = "machine-user";
	second.oidc.browser = { sub, name: "Machine User", email: `${sub}@example.org` };
	client = await NativeClient.discover(second.server, "Cerea Notes", "Test laptop");
	const context = await browser.newContext();
	const page = await context.newPage();
	const pending = await client.startSignIn();
	await toConsent(page, pending.url);
	await decide(page, "Allow");
	await pending.finish();

	// ── The computer ─────────────────────────────────────────────────────────
	await say({ content: ["Hello", " from", " the", " machine."], finishReason: "stop" });
	machine = await startMachine({ sub, cerea: second.server, policy: { terminal: "allowed" } });
	const computer = async () =>
		(await api("GET", "/computers")).items.find((c: Item) => c.name === machine?.name);
	await expect.poll(async () => (await computer())?.pending, { timeout: 60_000 }).toBe(true);
	const computerId: string = (await computer()).id;
	const [refused, problem] = await send("POST", "/computers/confirm", { id: computerId });
	expect([refused, problem.code]).toEqual([403, "confirm_in_browser"]);
	await page.goto(`${second.server}/code`);
	await page.getByRole("button", { name: "Confirm this computer" }).click();
	await expect.poll(async () => (await computer()).pending, { timeout: 60_000 }).toBe(false);
	await context.close();
	await expect.poll(async () => (await computer()).online, { timeout: 60_000 }).toBe(true);

	const workspace = await api("POST", "/workspaces", { computerId, path: machine.workspace });
	const engine = { computerId, engineId: "opencode", workspaceId: workspace.id };
	await expect
		.poll(
			async () => {
				const [, body] = await send("GET", "/agents/engines/models", engine);
				return (body.items ?? []).map((m: Item) => m.id);
			},
			{ timeout: 60_000 }
		)
		.toContain(MACHINE_MODEL);

	// ── A session, followed ──────────────────────────────────────────────────
	const fed: Item[] = [];
	const feed = await listen("/events", "Event_streamEvents", ({ event, data }) => {
		if (event === "agent") fed.push(data);
	});
	const { agent } = await api("POST", "/agents", {
		computerId,
		workspaceId: workspace.id,
		modeId: "build",
		title: "From the app",
	});
	const of = { computerId, agentId: agent.id as string };
	const session = new Followed(of);
	await session.open();

	await api("POST", "/agents/messages", { ...of, text: "say hello" });
	await session.answered("Hello from the machine.");
	await session.matchesTheTranscript();

	// ── An approval ──────────────────────────────────────────────────────────
	const written = join(machine.workspace, "out.txt");
	await say({
		toolCalls: [
			{
				id: "call_write",
				name: "bash",
				arguments: JSON.stringify({ command: "echo approved > out.txt", description: "write" }),
			},
		],
		content: ["Wrote the file."],
		finishReason: "stop",
		toolCallsOnce: true,
	});
	await api("POST", "/agents/messages", { ...of, text: "write the file" });
	const asked = async () => (await api("GET", "/agents/approvals", { computerId })).items;
	await expect.poll(async () => (await asked()).length, { timeout: 60_000 }).toBe(1);
	const [ask] = await asked();
	const once = ask.actions.find((a: Item) => a.action === "accept" && a.content?.scope === "once");
	const answer = {
		computerId,
		agentId: ask.agentId,
		id: ask.id,
		action: once.action,
		content: once.content,
	};
	expect(existsSync(written)).toBe(false);
	await api("POST", "/agents/approvals", answer);
	await expect.poll(() => existsSync(written), { timeout: 30_000 }).toBe(true);
	expect((await send("POST", "/agents/approvals", answer))[1].code).toBe("already_answered");
	await session.answered("Wrote the file.");

	// ── A dropped stream ─────────────────────────────────────────────────────
	await say(long(300));
	await api("POST", "/agents/messages", { ...of, text: "talk" });
	await expect.poll(() => session.text()).toContain("tok10 ");
	await session.close();
	await expect
		.poll(async () => JSON.stringify((await api("GET", "/agents/messages", of)).items))
		.toContain("tok30 ");
	await session.open();
	expect(session.resets, "the resume sends only what was missed").toBe(0);
	await session.answered("tok299 ");
	expect(session.text()).toContain(long(300).content?.join("").trim());
	await session.matchesTheTranscript();

	// ── Rename ───────────────────────────────────────────────────────────────
	await api("PATCH", "/agents", { ...of, name: "Renamed by the app" });
	const listed = (await api("GET", "/agents", { computerId })).items.find(
		(a: Item) => a.id === of.agentId
	);
	expect(listed).toMatchObject({ title: "Renamed by the app", modeId: "build" });

	// ── A terminal ───────────────────────────────────────────────────────────
	const terminal = await api("POST", "/terminals", {
		computerId,
		workspaceId: workspace.id,
		cols: 80,
		rows: 24,
	});
	expect(await runInTerminal(computerId, terminal.id, "exit 3\n")).toBe(3);
	const terminals = (await api("GET", "/terminals", { computerId, workspaceId: workspace.id }))
		.items;
	expect(terminals.find((t: Item) => t.id === terminal.id)).toMatchObject({
		state: "exited",
		exitCode: 3,
	});

	// ── Stop ─────────────────────────────────────────────────────────────────
	await say(long(600));
	await api("POST", "/agents/messages", { ...of, text: "talk on" });
	await expect.poll(() => session.state).toBe("running");
	await expect.poll(() => session.text().split("tok5 ").length).toBeGreaterThan(2);
	await api("POST", "/agents/stop", of);
	await expect.poll(() => session.state, { timeout: 30_000 }).not.toBe("running");
	expect(session.text()).not.toContain("tok599");
	await session.matchesTheTranscript();

	// ── galopin restarted in the middle of a turn ────────────────────────────
	await say(long(601));
	await api("POST", "/agents/messages", { ...of, text: "and on" });
	await expect.poll(() => session.state).toBe("running");
	await machine.restart();
	await expect.poll(() => session.ended, { timeout: 30_000 }).toBe(true);
	await session.close();
	await expect(async () => {
		await session.open();
		expect(session.ended).toBe(false);
	}).toPass({ timeout: 90_000 });
	await expect.poll(() => session.state, { timeout: 30_000 }).not.toBe("running");
	await say({ content: ["Still", " here."], finishReason: "stop" });
	await api("POST", "/agents/messages", { ...of, text: "and now?" });
	await session.answered("Still here.");
	await session.matchesTheTranscript();

	// ── Delete ───────────────────────────────────────────────────────────────
	await session.close();
	await api("DELETE", "/agents", of);
	await expect.poll(() => fed.at(-1)).toMatchObject({ agentId: of.agentId, state: "gone" });
	const [status, problem] = await send("GET", "/agents/detail", of);
	expect([status, problem.code]).toEqual([404, "not_found"]);
	expect(
		fed.filter((a) => a.agentId === ""),
		"no event of a nameless session"
	).toEqual([]);
	await feed.close();
});
