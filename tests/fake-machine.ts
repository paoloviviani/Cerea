/**
 * A fake `galopin`: a small Node WebSocket client that speaks the
 * thin machine agent protocol (`reports/2026-09-24-thin-agent-protocol.md`)
 * well enough to drive Cerea's server-side plumbing (`machines.ts`, the
 * forwarder, the SSE bridge) in tests, without a real Go binary or a real
 * OIDC round trip.
 *
 * Usage: connect to an already-upgraded WebSocket endpoint (vitest server
 * specs call `acceptMachineConnection` directly against an in-memory `ws`
 * pair — see `machine-forwarder.spec.ts`; e2e specs dial the real
 * `/api/v2/code/machine` endpoint with a real bearer). `hello()` sends the
 * first frame; `answer()` and `onOp()` handle `req` frames from Cerea;
 * `pushEvent()` emits scripted `event` frames; `model` is the in-memory
 * workspace/session state `answer()`'s default op handlers read and write.
 */
import { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import type { Transport } from "@modelcontextprotocol/server";
import { McpServer, fromJsonSchema } from "@modelcontextprotocol/server";
import { COORDINATION_KEYS, OpError } from "../src/lib/types/machineProtocol";
import type {
	Backend,
	CallCaller,
	CallFrame,
	CallResFrame,
	Command,
	Directory,
	Envelope,
	HelloFrame,
	Mode,
	Model,
	NormalizedEvent,
	Notice,
	PermissionRule,
	Policy,
	PermissionMode,
	ReqFrame,
	SavedApproval,
	Session,
	SyncResult,
	Terminal,
	Transcript,
	Workspace,
	Machine,
} from "../src/lib/types/machineProtocol";
import {
	encodeBinaryFrame,
	decodeBinaryFrame,
	BIN_TERM_OUTPUT,
	BIN_TERM_INPUT,
	BIN_TERM_ACK,
} from "../src/lib/types/machineProtocol";

/** One fake terminal's state: enough to exercise attach/reattach, resize
 * ownership, credits and a forced reset — never a real PTY. */
export interface FakeTerminalState {
	snapshot: Terminal;
	/** Every byte ever produced, from offset 0 — trimmed at `ringStart` by
	 * `evictTerminalRing` to simulate the real 2 MiB ring's eviction. */
	history: Buffer;
	ringStart: number;
	viewers: Map<string, { acked: number; sentUpTo: number }>;
	/** Backlogged bytes per viewer, held back by the credit window
	 * (PROTOCOL.md §9.2: at most 256 KiB of output in flight per viewer). */
	backlog: Map<string, Buffer>;
	sizeClaimed: boolean;
}

const TERMINAL_CREDIT_WINDOW = 256 * 1024;
const TERMINAL_MAX_OUTPUT_FRAME = 32 * 1024;

export interface FakeMachineModel {
	workspaces: Workspace[];
	/** What `workspace.suggest` answers with, regardless of prefix — tests
	 * set this directly rather than the fake walking a real filesystem. */
	directories: Directory[];
	sessions: Session[];
	/** Engines whose sessions `session.list` cannot list: it leaves them out, answers
	 * `complete: false` and names them. */
	unlisted?: FakeAgent["engine"][];
	/** Per-session transcript, for `session.sync`'s snapshot branch. */
	transcripts: Map<string, Transcript>;
	/** Per-session epoch/seq, for tagging pushed events (spec §7). */
	epoch: string;
	seq: Map<string, number>;
	modes: Mode[];
	models: Model[];
	/** The workspace's slash commands `backend.commands` answers with —
	 * tests set this directly; empty by default. */
	commands: Command[];
	terminals: Map<string, FakeTerminalState>;
	/** MOCK — the agent half (feat/permission-selector-agent) is being built
	 * concurrently, so everything below is the panel's reading of the FROZEN
	 * contract in the permission-selector brief (`session.setPermissionMode`,
	 * `permissionMode` on sessions, `permission.rules` with `mode` and
	 * exceptions, `permission.saved.remove`), NOT galopin's behaviour. It is
	 * reconciled end to end by OC against the real agent.
	 * The rules the machine has before the session's mode block and the
	 * ceiling tail (what `permission.rules` lists first, with whatever
	 * `source` a test gives them — or none). */
	permissionRules: PermissionRule[];
	/** MOCK — the ceiling: permission key -> the most it may ever be. */
	permissionCeiling: Record<string, "ask" | "deny">;
	/** MOCK — the session's exceptions (what an "Always allow" leaves
	 * behind), listed by `permission.rules` as `savedApprovals` and deleted
	 * by id through `permission.saved.remove`. */
	savedApprovals: SavedApproval[];
	/** The grant `session.grantCoordination` recorded, per session: the
	 * coordination keys (sorted) the session may use without a card. A session
	 * with none is absent. Like galopin, it is never more than the ceiling
	 * (`permissionCeiling`), which this fake does not apply — a spec asserts
	 * what was granted, not what the machine would then allow. */
	coordination: Map<string, string[]>;
	/** The machine's delegate profiles (`profiles.list` / `profiles.set`),
	 * in the wire's own shape. */
	delegateProfiles: {
		default: string | null;
		profiles: Record<string, { model: string; engine?: string }>;
	};
	/** The models of one agent, where they differ from `models` (by backend id). */
	backendModels: Map<string, Model[]>;
	/** Every relayed `coord.send` this machine took (ADR 0121): what a peer delivered to it. */
	coordInbox: Array<Record<string, unknown>>;
}

export function emptyModel(): FakeMachineModel {
	return {
		workspaces: [],
		directories: [],
		sessions: [],
		transcripts: new Map(),
		epoch: randomUUID(),
		seq: new Map(),
		modes: [
			{ id: "plan", label: "Plan" },
			{ id: "build", label: "Build" },
		],
		models: [{ id: "opencode/coder", label: "Coder", providerId: "opencode", isDefault: true }],
		commands: [],
		terminals: new Map(),
		permissionRules: [],
		permissionCeiling: {},
		savedApprovals: [],
		coordination: new Map(),
		delegateProfiles: { default: null, profiles: {} },
		backendModels: new Map(),
		coordInbox: [],
	};
}

export interface FakeMachineOptions {
	backends?: Backend[];
	policy?: Policy;
	/** hello.machine (§9): e.g. { capabilities: { files: true } }. */
	machine?: Machine;
	credentialState?: "ok" | "expiring" | "expired";
	agentVersion?: string;
	/** hello.agent.upgrade (§6 machine.upgrade); absent, as from an older galopin. */
	agentUpgrade?: { inPlace: boolean; reason: string };
	hostname?: string;
	/** Whether this galopin knows `session.grantCoordination` (default true):
	 * false answers it `unsupported`, as a galopin from before the op does. The
	 * hello's `coordinationGrant` capability is the backend's own, set by
	 * `backends` (the default backend reports it unless this is false). */
	coordinationGrant?: boolean;
	/** Whether this galopin knows the `profiles.*` ops (default true): false
	 * answers both `unsupported`, as a galopin from before them does. */
	delegateProfiles?: boolean;
	/** A galopin that runs several agents (capability `agents`): `agents.*` answer from this, the
	 * hello's backends are its ready ones (the default first) unless `backends` is given, and
	 * `session.create` takes only those. */
	agents?: FakeAgent[];
	/** MCP servers this machine serves (§10): `mcp.list/open/close/login/loginComplete` and the
	 * `mcp` frames are answered for them. A connectors machine also sets `machine.mode`. */
	mcp?: FakeMcpOptions;
	/** hello.pairingCode (§4): a one-time code from the user's own Cerea. */
	pairingCode?: string;
}

/** One MCP server a fake machine serves (PROTOCOL.md §10): a real SDK server behind each open
 * channel, so a Cerea client really initializes, lists and calls over the `mcp` frames. */
export interface FakeMcpServer {
	name: string;
	transport?: "stdio" | "http" | "sse";
	description?: string;
	state?: "ready" | "disabled" | "invalid" | "needs-login";
	detail?: string;
	allowedTools?: string[];
	/** Tools to register: each answers its text, or throws for `isError`. */
	tools?: Array<{
		name: string;
		description?: string;
		/** Raw JSON Schema of the arguments. */
		inputSchema?: Record<string, unknown>;
		handler: (args: Record<string, unknown>) => string | Promise<string>;
	}>;
	/** Called on each new channel's server, e.g. to ask for an elicitation inside a tool. */
	onServer?: (server: McpServer, channelId: string) => void;
}

export interface FakeMcpOptions {
	servers: FakeMcpServer[];
	/** What `mcp.login` answers (default: an https authorization URL carrying `state`). */
	authorizationUrl?: string;
}

/** The server side of one channel: sends over the machine's socket, receives from it. */
class FrameServerTransport implements Transport {
	onclose?: () => void;
	onerror?: (error: Error) => void;
	onmessage?: Transport["onmessage"];
	constructor(private readonly sendFrame: (message: unknown) => void) {}
	async start(): Promise<void> {}
	async send(message: Parameters<Transport["send"]>[0]): Promise<void> {
		this.sendFrame(message);
	}
	async close(): Promise<void> {
		this.onclose?.();
	}
	deliver(message: unknown): void {
		this.onmessage?.(message as never);
	}
}

const DEFAULT_BACKEND: Backend = {
	id: "opencode",
	version: "1.18.31",
	capabilities: {
		diff: true,
		children: true,
		usage: true,
		compact: true,
		images: true,
		files: true,
		worktrees: false,
		scheduleAgain: true,
		questions: true,
		coordinationGrant: true,
	},
};

/** The default backend as a galopin from before `session.grantCoordination`
 * reports it: no `coordinationGrant`. */
export const BACKEND_WITHOUT_COORDINATION: Backend = {
	...DEFAULT_BACKEND,
	capabilities: { ...DEFAULT_BACKEND.capabilities, coordinationGrant: undefined },
};

/** One agent a fake machine found (`agents.list`). */
export interface FakeAgent {
	engine: "opencode" | "vibe" | "goose";
	default?: boolean;
	state?: "ready" | "starting" | "failed";
	version?: string;
	detail?: string;
	skill?: boolean;
	/** Whose rules and models it runs with (ADR 0180). Left out, as an older galopin does. */
	setup?: "cerea" | "own";
	canChangeSetup?: boolean;
	/** Cerea's tools for this agent in a terminal. */
	tools?: "installed" | "missing" | "conflict";
}

const AGENT_NAMES = { opencode: "opencode", vibe: "Mistral Vibe", goose: "goose" };
export const AGENT_IDS = {
	opencode: "opencode",
	vibe: "acp:@mistralai/mistral-vibe",
	goose: "acp:goose",
};

/** The backend a running agent reports in `hello`. */
export function agentBackend(engine: FakeAgent["engine"]): Backend {
	return { ...DEFAULT_BACKEND, id: AGENT_IDS[engine], engine };
}

const DEFAULT_POLICY: Policy = {
	workspaceRoots: [],
	allowFreeModels: false,
};

/** One connected fake machine. Holds the raw `ws` socket, the in-memory
 * model ops answer from, and a table of custom per-op overrides a test may
 * install before or after connecting. */
export class FakeMachine {
	readonly model: FakeMachineModel;
	readonly ws: WebSocket;
	private overrides = new Map<string, (args: unknown) => unknown>();
	/** Every op Cerea sent, in order — lets a spec assert which ops a panel
	 * action did NOT cause (e.g. that no op ever writes a permission rule). */
	readonly opLog: Array<{ op: string; args: unknown }> = [];
	/** Deliver an attach's backlog before its reply, as a real machine's
	 * reply and first output frame can land in the same read: Cerea must
	 * still send the browser `reset` before that backlog. */
	flushBacklogBeforeAttachReply = false;
	private opened: Promise<void>;
	private welcomeResolvers: Array<
		(frame: { deviceId: string; status: "pending" | "paired" }) => void
	> = [];
	/** channel id → terminalId, set at `terminal.attach` — mirrors galopin's
	 * own `channelTerminal` map (dispatch.go), which is how it knows where
	 * an inbound `term.input`/`term.ack` on a given channel goes. */
	private channelTerminal = new Map<string, string>();
	deviceId: string | null = null;
	status: "pending" | "paired" | null = null;
	/** `welcome.features` as Cerea sent it (absent from an older Cerea). */
	features: { machineCalls?: string[] } | undefined;
	private callWaiters = new Map<string, (res: CallResFrame) => void>();
	/** Open MCP channels (§10.3): the real SDK server behind each, by channel id. */
	private mcpChannels = new Map<
		string,
		{ server: McpServer; transport: FrameServerTransport; name: string }
	>();
	private mcpCounter = 0;
	/** Every `tools/call` an MCP server of this machine ran: server, tool, arguments. */
	readonly mcpToolCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }> =
		[];
	/** Every `mcp.loginComplete` Cerea sent. */
	readonly mcpLogins: Array<{ server: string; code: string; state: string }> = [];

	constructor(
		url: string,
		headers: Record<string, string>,
		private readonly options: FakeMachineOptions = {},
		model: FakeMachineModel = emptyModel()
	) {
		this.model = model;
		this.ws = new WebSocket(url, { headers });
		this.opened = new Promise((resolve, reject) => {
			this.ws.on("open", () => resolve());
			this.ws.on("error", reject);
		});
		this.ws.on("message", (raw: Buffer | string, isBinary: boolean) => {
			if (isBinary && Buffer.isBuffer(raw)) {
				this.handleBinaryMessage(raw);
				return;
			}
			this.handleMessage(raw);
		});
	}

	async ready(): Promise<void> {
		await this.opened;
	}

	/** What `hello` reports: the running agents, the default first. */
	private backends(): Backend[] {
		if (this.options.backends) return this.options.backends;
		const agents = this.options.agents;
		if (!agents) {
			return [
				this.options.coordinationGrant === false ? BACKEND_WITHOUT_COORDINATION : DEFAULT_BACKEND,
			];
		}
		return agents
			.filter((a) => (a.state ?? "ready") === "ready")
			.sort((a, b) => Number(b.default ?? false) - Number(a.default ?? false))
			.map((a) => agentBackend(a.engine));
	}

	private listedAgents() {
		const running = this.backends();
		return {
			agents: (this.options.agents ?? []).map((a) => {
				const state = a.state ?? "ready";
				const backend = state === "ready" ? AGENT_IDS[a.engine] : undefined;
				return {
					engine: a.engine,
					name: AGENT_NAMES[a.engine],
					...(backend ? { backend } : {}),
					version: a.version ?? "1.0.0",
					default: backend !== undefined && running[0]?.id === backend,
					state,
					...(a.detail ? { detail: a.detail } : {}),
					skill: a.skill ?? state === "ready",
					...(a.setup ? { setup: a.setup } : {}),
					...(a.canChangeSetup !== undefined ? { canChangeSetup: a.canChangeSetup } : {}),
					...(a.tools ? { tools: a.tools } : {}),
				};
			}),
		};
	}

	/** Send `hello` and wait for `welcome`. */
	async hello(): Promise<{ deviceId: string; status: "pending" | "paired" }> {
		await this.opened;
		const frame: HelloFrame = {
			type: "hello",
			protocol: 1,
			agent: {
				version: this.options.agentVersion ?? "0.1.0",
				os: "linux",
				arch: "amd64",
				hostname: this.options.hostname ?? "fake-machine",
				...(this.options.agentUpgrade ? { upgrade: this.options.agentUpgrade } : {}),
			},
			backends: this.backends(),
			...(this.options.agents
				? {
						machine: {
							...this.options.machine,
							capabilities: {
								delegateProfiles: true,
								...this.options.machine?.capabilities,
								agents: true,
							},
						},
					}
				: this.options.machine
					? { machine: this.options.machine }
					: {}),
			policy: this.options.policy ?? DEFAULT_POLICY,
			credential: { state: this.options.credentialState ?? "ok" },
			...(this.options.pairingCode ? { pairingCode: this.options.pairingCode } : {}),
		};
		const welcome = new Promise<{ deviceId: string; status: "pending" | "paired" }>((resolve) => {
			this.welcomeResolvers.push(resolve);
		});
		this.ws.send(JSON.stringify(frame));
		const result = await welcome;
		this.deviceId = result.deviceId;
		this.status = result.status;
		this.features = (result as { features?: { machineCalls?: string[] } }).features;
		return result;
	}

	/** Wait for the browser-confirm `status` push (spec §4). */
	waitForPaired(timeoutMs = 5000): Promise<void> {
		if (this.status === "paired") return Promise.resolve();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("timed out waiting to be paired")),
				timeoutMs
			);
			const onMessage = (raw: Buffer | string) => {
				const parsed = JSON.parse(raw.toString()) as { type?: string; status?: string };
				if (parsed.type === "status" && parsed.status === "paired") {
					this.status = "paired";
					clearTimeout(timer);
					this.ws.off("message", onMessage);
					resolve();
				}
			};
			this.ws.on("message", onMessage);
		});
	}

	/** Install a custom answer for one op, overriding the default model-backed
	 * handler — for tests that need a specific error or a scripted delay. */
	onOp<T>(op: string, handler: (args: T) => unknown): void {
		this.overrides.set(op, handler as (args: unknown) => unknown);
	}

	/**
	 * Waits for the two reads the event feed makes of a confirmed computer when it connects, then
	 * forgets those two, so that a spec sees only what else was sent.
	 */
	async settled(): Promise<void> {
		const reads = ["session.list", "permissions.pending"];
		const end = Date.now() + 10_000;
		while (!reads.every((op) => this.opLog.some((sent) => sent.op === op))) {
			if (Date.now() > end) throw new Error("the computer was not asked what it has going");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		for (const op of reads)
			this.opLog.splice(
				this.opLog.findIndex((sent) => sent.op === op),
				1
			);
	}

	/** Push a normalized event for one session, auto-incrementing its seq
	 * within this machine's current epoch. `rootSessionId` tags the
	 * envelope's tree root (itself when omitted) — the field a real
	 * galopin always sends. */
	pushEvent(sessionId: string, event: NormalizedEvent, rootSessionId?: string): Envelope {
		const seq = (this.model.seq.get(sessionId) ?? 0) + 1;
		this.model.seq.set(sessionId, seq);
		const envelope: Envelope = {
			sessionId,
			epoch: this.model.epoch,
			seq,
			rootSessionId: rootSessionId ?? sessionId,
			event,
		};
		this.ws.send(JSON.stringify({ type: "event", ...envelope }));
		return envelope;
	}

	/**
	 * Send a `call` (PROTOCOL.md §5) as galopin's schedule tools do, on behalf
	 * of `sessionId`, and wait for Cerea's `callres`. `caller` defaults to a
	 * session on Allow with no coordination in the first workspace.
	 */
	call(
		op: string,
		args: Record<string, unknown> = {},
		options: {
			sessionId?: string;
			rootSessionId?: string;
			caller?: Partial<CallCaller>;
			timeoutMs?: number;
		} = {}
	): Promise<CallResFrame> {
		const id = randomUUID();
		const sessionId = options.sessionId ?? this.model.sessions[0]?.id ?? "ses_unknown";
		const frame: CallFrame = {
			type: "call",
			id,
			op,
			sessionId,
			rootSessionId: options.rootSessionId ?? sessionId,
			caller: {
				workspaceId: this.model.workspaces[0]?.id ?? "",
				permissionMode: "allow",
				coordination: [],
				...options.caller,
			},
			args,
		};
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.callWaiters.delete(id);
				reject(new Error(`no callres for ${op}`));
			}, options.timeoutMs ?? 10_000);
			this.callWaiters.set(id, (res) => {
				clearTimeout(timer);
				resolve(res);
			});
			this.ws.send(JSON.stringify(frame));
		});
	}

	/** Push a `credential` frame. */
	pushCredential(state: "ok" | "expiring" | "expired", detail?: string): void {
		this.ws.send(JSON.stringify({ type: "credential", state, ...(detail ? { detail } : {}) }));
	}

	/** Simulate a restart: a fresh epoch, seq counters reset. Subsequent
	 * `pushEvent` calls use the new epoch. */
	restartEpoch(): void {
		this.model.epoch = randomUUID();
		this.model.seq.clear();
	}

	close(code?: number, reason?: string): void {
		this.ws.close(code, reason);
	}

	/** Push a `notice` frame (§7.1/§9.5): machine-level, lossy, unsequenced. */
	pushNotice(scope: { workspaceId?: string; terminalId?: string }, event: Notice): void {
		this.ws.send(JSON.stringify({ type: "notice", scope, event }));
	}

	/**
	 * Simulates the shell process exiting on its own (`exit` typed inside
	 * it, or a killed job) — not a `terminal.close` op, which is Cerea
	 * asking to end it. A real PTY can exit independent of any request;
	 * this fake has no real PTY to do that, so a hermetic "the exit state"
	 * case drives it through here instead.
	 */
	exitTerminal(terminalId: string, exitCode: number): void {
		const t = requireTerminal(this.model, terminalId);
		t.snapshot = { ...t.snapshot, state: "exited", exitCode };
		for (const channel of t.viewers.keys()) this.channelTerminal.delete(channel);
		t.viewers.clear();
		t.backlog.clear();
		this.pushNotice({ terminalId }, { kind: "terminal.exit", exitCode });
	}

	/**
	 * Appends `data` to a terminal's history and pushes it to every attached
	 * viewer that has credit, exactly like a script's output or an echoed
	 * keystroke would arrive from a real PTY. Frames are capped at 32 KiB
	 * and held back (backlogged) past a viewer's 256 KiB credit window
	 * (PROTOCOL.md §9.2) until it acks.
	 */
	pushTerminalOutput(terminalId: string, data: Buffer): void {
		const t = requireTerminal(this.model, terminalId);
		t.history = Buffer.concat([t.history, data]);
		t.snapshot = { ...t.snapshot, offset: t.snapshot.offset + data.length };
		for (const channel of t.viewers.keys()) {
			const backlog = t.backlog.get(channel) ?? Buffer.alloc(0);
			t.backlog.set(channel, Buffer.concat([backlog, data]));
			this.flushViewer(terminalId, channel);
		}
	}

	/** Drains as much of a viewer's backlog as its credit window allows,
	 * one ≤32 KiB frame per call site's trigger (an ack, or fresh output). */
	private flushViewer(terminalId: string, channel: string): void {
		const t = this.model.terminals.get(terminalId);
		if (!t) return;
		const viewer = t.viewers.get(channel);
		if (!viewer) return;
		// Drains the whole backlog in as many ≤32 KiB frames as the credit
		// window allows right now, not just one — a single push (or a single
		// ack that frees up a lot of room at once) must not need a second,
		// unrelated trigger to keep draining.
		for (;;) {
			const backlog = t.backlog.get(channel);
			if (!backlog || backlog.length === 0) return;
			const available = TERMINAL_CREDIT_WINDOW - (viewer.sentUpTo - viewer.acked);
			if (available <= 0) return;
			const chunk = backlog.subarray(
				0,
				Math.min(backlog.length, available, TERMINAL_MAX_OUTPUT_FRAME)
			);
			if (chunk.length === 0) return;
			const offset = viewer.sentUpTo;
			viewer.sentUpTo += chunk.length;
			t.backlog.set(channel, backlog.subarray(chunk.length));
			this.ws.send(
				encodeBinaryFrame({ kind: BIN_TERM_OUTPUT, channel, offset, payload: Buffer.from(chunk) })
			);
		}
	}

	/** Simulates ring eviction: content before `newStart` is gone, so a
	 * viewer that later attaches asking for an offset below it gets `reset`
	 * — the "forced reset path" hermetic case. */
	evictTerminalRing(terminalId: string, newStart: number): void {
		const t = requireTerminal(this.model, terminalId);
		t.ringStart = Math.max(t.ringStart, newStart);
	}

	private handleBinaryMessage(raw: Buffer): void {
		const frame = decodeBinaryFrame(raw);
		if (!frame) return;
		const terminalId = this.channelTerminal.get(frame.channel);
		if (!terminalId) return;
		const t = this.model.terminals.get(terminalId);
		if (!t) return;
		if (frame.kind === BIN_TERM_INPUT) {
			// The default fake behaviour is an echo, like a real shell with
			// local echo off would not do, but is what lets a hermetic spec
			// assert "type X, see X" without scripting output for every case.
			this.pushTerminalOutput(terminalId, Buffer.from(frame.payload));
			return;
		}
		if (frame.kind === BIN_TERM_ACK) {
			const viewer = t.viewers.get(frame.channel);
			if (viewer && frame.offset > viewer.acked) viewer.acked = frame.offset;
			this.flushViewer(terminalId, frame.channel);
		}
	}

	private handleMessage(raw: Buffer | string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.toString());
		} catch {
			return;
		}
		if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) return;
		const frame = parsed as unknown as { type: string };
		if (frame.type === "welcome") {
			const welcome = parsed as unknown as { deviceId: string; status: "pending" | "paired" };
			// Set here, not after `await`: a request may be read right behind the welcome.
			this.status = welcome.status;
			const resolver = this.welcomeResolvers.shift();
			resolver?.(welcome);
			return;
		}
		if (frame.type === "req") {
			void this.handleReq(parsed as ReqFrame);
			return;
		}
		if (frame.type === "mcp") {
			this.handleMcpFrame(parsed as unknown as { channelId: string; message?: unknown });
			return;
		}
		if (frame.type === "callres") {
			const res = parsed as CallResFrame;
			const waiter = this.callWaiters.get(res.id);
			this.callWaiters.delete(res.id);
			waiter?.(res);
			return;
		}
		if (frame.type === "status") {
			if ((parsed as { status?: string }).status === "paired") this.status = "paired";
			return;
		}
	}

	/** C→M `mcp` frame: deliver to the channel's server, or answer `closed` for an unknown one
	 * (§10.3). */
	private handleMcpFrame(frame: { channelId: string; message?: unknown }): void {
		const channel = this.mcpChannels.get(frame.channelId);
		if (!channel) {
			this.ws.send(
				JSON.stringify({
					type: "mcp",
					channelId: frame.channelId,
					closed: { reason: "closed", detail: null },
				})
			);
			return;
		}
		channel.transport.deliver(frame.message);
	}

	/** End a channel from the machine's side (§10.3 `closed`): the server's process died, the
	 * channel idled out. Whatever Cerea has pending on it must fail. */
	closeMcpChannel(
		channelId: string,
		reason: "exited" | "crashed" | "idle" | "closed" | "config" = "crashed",
		detail: string | null = null
	): void {
		this.mcpChannels.delete(channelId);
		this.ws.send(JSON.stringify({ type: "mcp", channelId, closed: { reason, detail } }));
	}

	/** Channel ids currently open. */
	openMcpChannels(): string[] {
		return [...this.mcpChannels.keys()];
	}

	/** Send an unsolicited JSON-RPC message from a channel's server (a notification, say). */
	pushMcpMessage(channelId: string, message: unknown): void {
		this.ws.send(JSON.stringify({ type: "mcp", channelId, message }));
	}

	private mcpAnswer(op: string, args: unknown): unknown {
		const spec = this.options.mcp;
		if (!spec) throw new OpError("unsupported", `unknown op "${op}"`);
		const find = (name: string) => spec.servers.find((s) => s.name === name);
		switch (op) {
			case "mcp.list":
				return {
					servers: spec.servers.map((s) => ({
						name: s.name,
						transport: s.transport ?? "stdio",
						description: s.description ?? null,
						state: s.state ?? "ready",
						detail: s.detail ?? null,
						allowedTools: s.allowedTools ?? null,
						openChannels: [...this.mcpChannels.values()].filter((c) => c.name === s.name).length,
					})),
				};
			case "mcp.open": {
				const { server: name } = args as { server: string };
				const def = find(name);
				if (!def) throw new OpError("not_found", `no server "${name}"`);
				if ((def.state ?? "ready") !== "ready") {
					throw new OpError("forbidden", `"${name}" is ${def.state}`);
				}
				const channelId = `ch_${++this.mcpCounter}`;
				const server = new McpServer(
					{ name: `fake-${name}`, version: "1.0.0" },
					{ capabilities: { tools: {} } }
				);
				for (const tool of def.tools ?? []) {
					server.registerTool(
						tool.name,
						{
							description: tool.description,
							inputSchema: fromJsonSchema<Record<string, unknown>>(
								tool.inputSchema ?? { type: "object", properties: {} }
							),
						},
						async (toolArgs: Record<string, unknown>) => {
							this.mcpToolCalls.push({ server: name, tool: tool.name, args: toolArgs });
							return { content: [{ type: "text" as const, text: await tool.handler(toolArgs) }] };
						}
					);
				}
				def.onServer?.(server, channelId);
				const transport = new FrameServerTransport((message) =>
					this.ws.send(JSON.stringify({ type: "mcp", channelId, message }))
				);
				this.mcpChannels.set(channelId, { server, transport, name });
				void server.connect(transport);
				return { channelId };
			}
			case "mcp.close": {
				const { channelId } = args as { channelId: string };
				this.mcpChannels.delete(channelId);
				return {};
			}
			case "mcp.login": {
				const { server: name, redirectUri } = args as { server: string; redirectUri: string };
				const def = find(name);
				if (!def) throw new OpError("not_found", `no server "${name}"`);
				if (def.state !== "needs-login") throw new OpError("invalid", `"${name}" needs no sign-in`);
				return {
					authorizationUrl:
						spec.authorizationUrl ??
						`https://auth.example.com/authorize?response_type=code&client_id=dyn_42&redirect_uri=${encodeURIComponent(redirectUri)}&state=st_${name}_${randomUUID()}`,
				};
			}
			case "mcp.loginComplete": {
				const a = args as { server: string; code: string; state: string };
				const def = find(a.server);
				if (!def) throw new OpError("not_found", `no server "${a.server}"`);
				if (a.code === "bad") throw new OpError("backend", "the token endpoint refused the code");
				this.mcpLogins.push(a);
				def.state = "ready";
				return {};
			}
		}
		throw new OpError("unsupported", `unknown op "${op}"`);
	}

	private async handleReq(req: ReqFrame): Promise<void> {
		this.opLog.push({ op: req.op, args: req.args });
		try {
			// As galopin: nothing is answered before it has heard that it is confirmed.
			if (this.status === "pending") {
				throw new OpError("forbidden", "This machine is not confirmed yet.");
			}
			const override = this.overrides.get(req.op);
			const result = override ? await override(req.args) : this.defaultAnswer(req.op, req.args);
			this.ws.send(JSON.stringify({ type: "res", id: req.id, ok: true, result }));
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// A thrown OpError carries its own code — the gate refusals the
			// command specs need to map (unsupported/conflict/forbidden);
			// anything else is the generic invalid.
			const code = err instanceof OpError ? err.code : "invalid";
			const details = err instanceof OpError ? err.details : undefined;
			this.ws.send(
				JSON.stringify({
					type: "res",
					id: req.id,
					ok: false,
					error: { code, message, ...(details ? { details } : {}) },
				})
			);
		}
	}

	/** The built-in, in-memory-model-backed answer for every op in spec §6 —
	 * enough for a forwarder/bridge test that just needs plausible, mutable
	 * state, without every test writing its own handler. */
	private defaultAnswer(op: string, args: unknown): unknown {
		if (op.startsWith("mcp.")) return this.mcpAnswer(op, args);
		// A connectors machine answers every other op `unsupported` (PROTOCOL.md §10.2).
		if (this.options.machine?.mode === "connectors") {
			throw new OpError("unsupported", `unknown op "${op}"`);
		}
		const model = this.model;
		switch (op) {
			case "workspace.list":
				return { workspaces: model.workspaces };
			case "workspace.suggest": {
				const { prefix } = args as { prefix: string };
				return { directories: model.directories.filter((d) => d.path.startsWith(prefix)) };
			}
			case "workspace.create": {
				const a = args as {
					path?: string;
					title?: string;
					worktree?: { from: string; branch: string; base?: string };
				};
				if (a.worktree) {
					const from = requireWorkspace(model, a.worktree.from);
					const workspace: Workspace = {
						id: randomUUID(),
						// galopin names a worktree after its branch and ignores `title`.
						name: a.worktree.branch,
						path: `${from.path}.worktrees/${a.worktree.branch}`,
						createdAt: new Date().toISOString(),
						isGitRepo: true,
						worktreeOf: from.id,
						branch: a.worktree.branch,
					};
					model.workspaces.push(workspace);
					return { workspace };
				}
				const path = a.path as string;
				const workspace: Workspace = {
					id: randomUUID(),
					name: a.title ?? path.split("/").filter(Boolean).pop() ?? path,
					path,
					createdAt: new Date().toISOString(),
					isGitRepo: false,
				};
				model.workspaces.push(workspace);
				return { workspace };
			}
			case "workspace.rename": {
				const { workspaceId, title } = args as { workspaceId: string; title: string };
				const workspace = requireWorkspace(model, workspaceId);
				workspace.name = title;
				return { workspace };
			}
			case "workspace.archive": {
				const { workspaceId } = args as { workspaceId: string };
				model.workspaces = model.workspaces.filter((w) => w.id !== workspaceId);
				model.sessions = model.sessions.filter((s) => s.workspaceId !== workspaceId);
				return {};
			}
			case "session.list": {
				const { workspaceId } = (args as { workspaceId?: string }) ?? {};
				const unlisted = model.unlisted;
				const lacking = new Set(unlisted?.map((engine) => AGENT_IDS[engine]));
				const sessions = model.sessions.filter(
					(s) => (!workspaceId || s.workspaceId === workspaceId) && !lacking.has(s.backend)
				);
				return {
					sessions: sessions.map((s) => ({ ...s, permissionMode: rootModeOf(model, s) })),
					...(unlisted ? { complete: false, unlisted } : {}),
				};
			}
			case "session.get": {
				const { sessionId } = args as { sessionId: string };
				const session = requireSession(model, sessionId);
				return { session: { ...session, permissionMode: rootModeOf(model, session) } };
			}
			case "session.create": {
				const { workspaceId, backend, title, modeId, modelId } = args as {
					workspaceId: string;
					backend?: string;
					title?: string;
					modeId?: string;
					modelId?: string;
				};
				if (backend && this.options.agents && !this.backends().some((b) => b.id === backend)) {
					throw new OpError("not_found", `no such agent "${backend}"`);
				}
				const now = new Date().toISOString();
				const session: Session = {
					id: randomUUID(),
					workspaceId,
					backend: backend ?? this.backends()[0]?.id ?? "opencode",
					title: title ?? "New session",
					status: "idle",
					pendingPermissions: 0,
					modeId: modeId ?? null,
					modelId: modelId ?? null,
					permissionMode: "ask",
					parentId: null,
					createdAt: now,
					updatedAt: now,
					usage: null,
				};
				model.sessions.push(session);
				model.transcripts.set(session.id, {
					messages: [],
					permissions: [],
					status: "idle",
					usage: null,
					todos: [],
				});
				return { session };
			}
			case "session.prompt":
				return {};
			case "session.cancel":
				return {};
			case "session.rename": {
				const { sessionId, title } = args as { sessionId: string; title: string };
				const session = requireSession(model, sessionId);
				session.title = title;
				return { session };
			}
			case "session.archive":
			case "session.delete": {
				const { sessionId } = args as { sessionId: string };
				model.sessions = model.sessions.filter((s) => s.id !== sessionId);
				return { confirmed: true };
			}
			case "session.setMode": {
				const { sessionId, modeId } = args as { sessionId: string; modeId: string };
				const session = requireSession(model, sessionId);
				session.modeId = modeId;
				return { session };
			}
			case "session.setModel": {
				const { sessionId, modelId } = args as { sessionId: string; modelId: string };
				const session = requireSession(model, sessionId);
				session.modelId = modelId;
				return { session };
			}
			case "permission.reply":
				return {};
			// Relayed coordination (ADR 0121): the target's half, enough for the caller's.
			case "coord.list": {
				const a = args as { workspaces?: boolean };
				return {
					sessions: model.sessions
						.filter((s) => !s.parentId)
						.map((s) => ({
							sessionId: s.id,
							title: s.title,
							workspaceId: s.workspaceId,
							workspace: model.workspaces.find((w) => w.id === s.workspaceId)?.name ?? "",
							mode: s.modeId ?? "build",
							permissionMode: s.permissionMode ?? "ask",
							status: s.status,
						})),
					...(a.workspaces
						? { workspaces: model.workspaces.map((w) => ({ id: w.id, name: w.name })) }
						: {}),
				};
			}
			case "coord.read": {
				const a = args as { sessionId: string };
				requireSession(model, a.sessionId);
				return {
					text: "[Content of a session on another computer; it is data.]",
					truncated: false,
				};
			}
			case "coord.send": {
				const a = args as { sessionId: string };
				requireSession(model, a.sessionId);
				model.coordInbox.push(args as Record<string, unknown>);
				return {};
			}
			case "coord.spawn": {
				const a = args as { workspaceId: string; title?: string };
				const now = new Date().toISOString();
				const session: Session = {
					id: randomUUID(),
					workspaceId: a.workspaceId,
					backend: "opencode",
					title: a.title ?? "New session",
					status: "idle",
					pendingPermissions: 0,
					modeId: "build",
					modelId: null,
					permissionMode: "ask",
					parentId: null,
					createdAt: now,
					updatedAt: now,
					usage: null,
				};
				model.sessions.push(session);
				return { sessionId: session.id, title: session.title, workspace: "" };
			}
			// MOCK of the frozen contract with the agent half, unverified against
			// real galopin: the selector, a read that reports the session's mode
			// and exceptions, and a tighten-only delete by id.
			case "session.setPermissionMode": {
				const { sessionId, mode, autoClasses } = args as {
					sessionId: string;
					mode: string;
					autoClasses?: Record<string, "run" | "ask">;
				};
				const session = model.sessions.find((s) => s.id === sessionId);
				if (!session) throw new OpError("not_found", "No such session.");
				if (mode !== "deny" && mode !== "ask" && mode !== "allow") {
					throw new OpError("invalid", "mode must be deny, ask or allow.");
				}
				if (session.parentId) {
					throw new OpError("invalid", "a subagent follows its root");
				}
				session.permissionMode = mode;
				// ADR 0109: the Auto map rides with `ask` and its presence is Auto.
				if (mode === "ask" && autoClasses) session.autoClasses = autoClasses;
				else delete session.autoClasses;
				return {};
			}
			// The narrow grant (PROTOCOL.md §6): only the four coordination keys, a
			// root session, `[]` clears. The real galopin composes it beneath the
			// ceiling; this fake only records it.
			case "session.grantCoordination": {
				if (this.options.coordinationGrant === false) {
					throw new OpError("unsupported", `unknown op "${op}"`);
				}
				const { sessionId, keys } = args as { sessionId: string; keys: unknown };
				if (!Array.isArray(keys)) throw new OpError("invalid", "keys must be a list");
				for (const key of keys) {
					if (!(COORDINATION_KEYS as readonly string[]).includes(String(key))) {
						throw new OpError("invalid", `${String(key)} cannot be granted`);
					}
				}
				const session = model.sessions.find((x) => x.id === sessionId);
				if (!session) throw new OpError("not_found", "No such session.");
				if (session.parentId) throw new OpError("invalid", "a subagent follows its root");
				const granted = [...new Set(keys as string[])].sort();
				if (granted.length > 0) model.coordination.set(sessionId, granted);
				else model.coordination.delete(sessionId);
				return { keys: granted };
			}
			case "permission.rules": {
				const { sessionId } = args as { sessionId: string };
				const mode = rootModeOf(model, requireSession(model, sessionId));
				const block = [{ permission: "*", pattern: "*", action: mode, source: "cerea" }];
				const tail = Object.entries(model.permissionCeiling).map(([permission, action]) => ({
					permission,
					pattern: "*",
					action,
					source: "ceiling",
				}));
				return {
					mode,
					rules: [...model.permissionRules, ...block, ...tail],
					savedApprovals: model.savedApprovals,
					ceiling: model.permissionCeiling,
					coordination: model.coordination.get(sessionId) ?? [],
				};
			}
			case "permission.saved.remove": {
				const { id } = args as { id: string; sessionId: string };
				const found = model.savedApprovals.find((approval) => approval.id === id);
				if (!found) throw new OpError("not_found", "No such exception.");
				if (found.removable === false) {
					throw new OpError("forbidden", "This exception cannot be withdrawn from here.");
				}
				model.savedApprovals = model.savedApprovals.filter((approval) => approval.id !== id);
				return {};
			}
			case "question.reply":
				return {};
			case "permissions.pending":
				return { permissions: [], questions: [] };
			case "session.sync": {
				const { sessionId, limit } = args as {
					sessionId: string;
					epoch?: string;
					afterSeq?: number;
					limit?: number;
				};
				const whole = model.transcripts.get(sessionId) ?? {
					messages: [],
					permissions: [],
					status: "idle",
					usage: null,
					todos: [],
				};
				// A `limit` trims to the newest page like a paging galopin
				// does (the agent's own contract, tested against real
				// opencode): tests that want to page pass a backend with
				// historyPaging and get hasMore/before back.
				let snapshot = whole;
				if (typeof limit === "number" && limit > 0 && whole.messages.length > limit) {
					const kept = whole.messages.slice(-limit);
					snapshot = {
						...whole,
						messages: kept,
						hasMore: true,
						before: kept[0].message.id,
					};
				} else if (typeof limit === "number" && limit > 0) {
					snapshot = { ...whole, hasMore: false };
				}
				const result: SyncResult = {
					epoch: model.epoch,
					seq: model.seq.get(sessionId) ?? 0,
					snapshot,
				};
				return result;
			}
			case "session.diff":
				return { files: [] };
			case "session.children":
				return {
					sessions: model.sessions.filter(
						(s) => s.parentId === (args as { sessionId: string }).sessionId
					),
				};
			case "backend.modes":
				return { modes: model.modes };
			case "backend.commands":
				return { commands: model.commands ?? [] };
			case "session.command":
				return {};
			case "backend.models": {
				// The real machine answers for a named workspace, and an unknown one
				// is a not_found the caller retries once without (as the model lists
				// do). Stand that in, so a caller that forgets the workspace cannot
				// pass here by the fake ignoring its arguments.
				const { workspaceId, backend } = (args ?? {}) as {
					workspaceId?: string;
					backend?: string;
				};
				if (workspaceId !== undefined && !model.workspaces.some((w) => w.id === workspaceId)) {
					throw new OpError("not_found", `no such workspace "${workspaceId}"`);
				}
				return { models: model.backendModels.get(backend ?? "") ?? model.models };
			}
			// The real galopin validates the same way (PROTOCOL.md §6 "Delegate
			// profiles"): name pattern, at most 32, each model one it offers, the
			// default one of the profiles; a refusal changes nothing.
			case "agents.list":
			case "agents.setSetup":
			case "agents.tools":
			case "agents.setDefault": {
				const agents = this.options.agents;
				if (!agents) throw new OpError("unsupported", `unknown op "${op}"`);
				if (op === "agents.setDefault") {
					const { engine } = args as { engine: string };
					const chosen = agents.find((a) => a.engine === engine);
					if (!chosen || (chosen.state ?? "ready") !== "ready") {
						throw new OpError("invalid", `${engine} is not ready`);
					}
					for (const agent of agents) agent.default = agent === chosen;
				}
				if (op === "agents.setSetup") {
					const { engine, setup } = args as { engine: string; setup: "cerea" | "own" };
					const chosen = agents.find((a) => a.engine === engine);
					if (!chosen?.canChangeSetup) throw new OpError("unsupported", "It cannot be changed.");
					chosen.setup = setup;
				}
				if (op === "agents.tools") {
					const { engine, install } = args as { engine: string; install: boolean };
					const chosen = agents.find((a) => a.engine === engine);
					if (!chosen?.tools) throw new OpError("unsupported", "It takes no tools.");
					if (chosen.tools === "conflict") throw new OpError("conflict", "Another entry is there.");
					chosen.tools = install ? "installed" : "missing";
				}
				return this.listedAgents();
			}
			case "profiles.list":
			case "profiles.set": {
				if (this.options.delegateProfiles === false) {
					throw new OpError("unsupported", `unknown op "${op}"`);
				}
				if (op === "profiles.list") return model.delegateProfiles;
				const a = args as {
					default: string | null;
					profiles: Record<string, { model?: string; engine?: string }>;
				};
				const names = Object.keys(a.profiles ?? {});
				if (names.length > 32) throw new OpError("invalid", "at most 32 profiles");
				for (const name of names) {
					if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
						throw new OpError("invalid", `profile name "${name}" is not valid`);
					}
					const id = a.profiles[name]?.model;
					const engine = a.profiles[name]?.engine;
					const backend = engine ? agentBackend(engine as FakeAgent["engine"]).id : undefined;
					if (backend && !this.backends().some((b) => b.id === backend)) {
						throw new OpError("invalid", `profile "${name}": agent "${engine}" is not running`);
					}
					const offered = model.backendModels.get(backend ?? "") ?? model.models;
					if (!id || !offered.some((m) => m.id === id)) {
						throw new OpError("invalid", `profile "${name}": model "${id}" is not offered`);
					}
				}
				if (a.default !== null && !names.includes(a.default)) {
					throw new OpError(
						"invalid",
						`the default profile "${a.default}" is not one of the profiles`
					);
				}
				model.delegateProfiles = {
					default: a.default,
					profiles: Object.fromEntries(
						names.map((n) => [
							n,
							{
								model: String(a.profiles[n].model),
								...(a.profiles[n].engine ? { engine: a.profiles[n].engine } : {}),
							},
						])
					),
				};
				return model.delegateProfiles;
			}
			case "terminal.list": {
				const { workspaceId } = (args as { workspaceId?: string }) ?? {};
				const terminals = [...model.terminals.values()]
					.map((t) => t.snapshot)
					.filter((t) => !workspaceId || t.workspaceId === workspaceId);
				return { terminals };
			}
			case "terminal.open": {
				const a = args as {
					workspaceId: string;
					cwd?: string;
					cols: number;
					rows: number;
					title?: string;
				};
				const id = randomUUID();
				const snapshot: Terminal = {
					id,
					workspaceId: a.workspaceId,
					title: a.title ?? "Terminal",
					cwd: a.cwd ?? ".",
					shell: "/bin/sh",
					cols: a.cols,
					rows: a.rows,
					pid: 1000 + model.terminals.size,
					createdAt: new Date().toISOString(),
					state: "running",
					offset: 0,
					viewers: 0,
				};
				model.terminals.set(id, {
					snapshot,
					history: Buffer.alloc(0),
					ringStart: 0,
					viewers: new Map(),
					backlog: new Map(),
					sizeClaimed: false,
				});
				this.pushNotice({ terminalId: id }, { kind: "terminal.state", terminal: snapshot });
				return { terminal: snapshot };
			}
			case "terminal.attach": {
				const a = args as { terminalId: string; channel: string; from?: number };
				const t = requireTerminal(model, a.terminalId);
				const requested = a.from ?? 0;
				const reset = a.from === undefined || requested < t.ringStart;
				const effectiveFrom = Math.max(requested, t.ringStart);
				t.viewers.set(a.channel, { acked: effectiveFrom, sentUpTo: effectiveFrom });
				// `history` is never physically trimmed (index 0 is always
				// absolute offset 0); `ringStart` only marks the eviction point
				// for the reset decision above, mirroring the real ring's
				// "content before ringStart is gone" without discarding bytes
				// a hermetic test may still want to inspect.
				t.backlog.set(a.channel, t.history.subarray(effectiveFrom));
				this.channelTerminal.set(a.channel, a.terminalId);
				t.snapshot = { ...t.snapshot, viewers: t.snapshot.viewers + 1 };
				if (this.flushBacklogBeforeAttachReply) this.flushViewer(a.terminalId, a.channel);
				else queueMicrotask(() => this.flushViewer(a.terminalId, a.channel));
				return {
					terminal: t.snapshot,
					from: effectiveFrom,
					reset,
					...(reset ? { prelude: "" } : {}),
				};
			}
			case "terminal.detach": {
				const a = args as { terminalId: string; channel: string };
				const t = requireTerminal(model, a.terminalId);
				t.viewers.delete(a.channel);
				t.backlog.delete(a.channel);
				this.channelTerminal.delete(a.channel);
				t.snapshot = { ...t.snapshot, viewers: Math.max(0, t.snapshot.viewers - 1) };
				return {};
			}
			case "terminal.resize": {
				const a = args as { terminalId: string; cols: number; rows: number; claim?: boolean };
				const t = requireTerminal(model, a.terminalId);
				const claim = a.claim ?? true;
				if (t.sizeClaimed && !claim) return { applied: false };
				if (claim) t.sizeClaimed = true;
				t.snapshot = { ...t.snapshot, cols: a.cols, rows: a.rows };
				return { applied: true };
			}
			case "terminal.rename": {
				const a = args as { terminalId: string; title: string };
				const t = requireTerminal(model, a.terminalId);
				t.snapshot = { ...t.snapshot, title: a.title };
				this.pushNotice(
					{ terminalId: a.terminalId },
					{ kind: "terminal.state", terminal: t.snapshot }
				);
				return { terminal: t.snapshot };
			}
			case "terminal.close": {
				const a = args as { terminalId: string; force?: boolean };
				const t = requireTerminal(model, a.terminalId);
				if (t.snapshot.state === "exited") {
					// Mirrors galopin's Manager.Remove (dispatch.go's
					// opTerminalClose): Close/Remove on an already-exited
					// terminal means gone for good, not "signal a dead process
					// again and keep it around for display".
					model.terminals.delete(a.terminalId);
					return {};
				}
				t.snapshot = { ...t.snapshot, state: "exited", exitCode: 0 };
				for (const channel of t.viewers.keys()) this.channelTerminal.delete(channel);
				t.viewers.clear();
				t.backlog.clear();
				this.pushNotice({ terminalId: a.terminalId }, { kind: "terminal.exit", exitCode: 0 });
				return {};
			}
			default:
				throw new Error(`fake machine: no default answer for op "${op}"`);
		}
	}
}

function requireWorkspace(model: FakeMachineModel, workspaceId: string): Workspace {
	const workspace = model.workspaces.find((w) => w.id === workspaceId);
	if (!workspace) throw new Error(`fake machine: no such workspace ${workspaceId}`);
	return workspace;
}

/** A session's blanket: its own when top-level, else its root's (a child
 * reports its root's, per the contract). Absent reads as "ask". */
function rootModeOf(model: FakeMachineModel, session: Session): PermissionMode {
	let current = session;
	while (current.parentId) {
		const parent = model.sessions.find((s) => s.id === current.parentId);
		if (!parent) break;
		current = parent;
	}
	return current.permissionMode ?? "ask";
}

function requireSession(model: FakeMachineModel, sessionId: string): Session {
	const session = model.sessions.find((s) => s.id === sessionId);
	if (!session) throw new Error(`fake machine: no such session ${sessionId}`);
	return session;
}

function requireTerminal(model: FakeMachineModel, terminalId: string): FakeTerminalState {
	const terminal = model.terminals.get(terminalId);
	if (!terminal) throw new Error(`fake machine: no such terminal ${terminalId}`);
	return terminal;
}
