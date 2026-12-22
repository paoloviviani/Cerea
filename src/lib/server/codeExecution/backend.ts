import type { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import type { CodeExecutionOutcome } from "#lib/types/ParkedCall.ts";
import type { MessageUpdate } from "#lib/types/MessageUpdate.ts";
import { browserBackend } from "./browserBackend";
import { serverBackend } from "./serverBackend";
import { sandboxSettings } from "#lib/server/sandbox/boot.ts";
import type { RunToolServer } from "#lib/server/runTools/server.ts";
import { sandboxHealthKnown, sandboxUsable } from "./sandboxHealth";
import { appConfig } from "#lib/server/appConfig.ts";
import { runsPython } from "./abilities";

/**
 * Where model-written code runs. One setting, read in this module only:
 *
 * - `browser` (the default): the signed-in person's own Pyodide sandbox. The
 *   turn parks on the page (`parkedCalls`, kind `code`) and the page posts the
 *   outcome back. Python fences run automatically in the same sandbox, but only where the
 *   `execute_code` tool is not offered (`chatFencesRun`).
 * - `server`: the `execute_code` tool runs in a gVisor sandbox the sandbox manager leases to the
 *   conversation (ADR 0115, `serverBackend.ts`). Chosen only where `SANDBOX` is on and the manager
 *   answers; otherwise it is the browser backend, and that is logged. Python fences run in the
 *   person's browser only where the tool is not offered (`chatFencesRun`).
 * - `off`: no code execution at all: no `execute_code` tool, no auto-run
 *   fences, no Run button, no execution wording in the system prompt.
 *
 * Mapping from the older flag: `CHAT_CODE_EXECUTION` unset means `browser`, and
 * `CHAT_CODE_TOOL_ENABLED` keeps its meaning inside it (the `execute_code` tool
 * is offered only when it is `true`). `off` wins over it. Python fences in chat run in the
 * person's browser only where the tool is not offered (`chatFencesRun`): where it is, code runs
 * through the tool, and a fence quoting code the model already ran must not run a second time.
 */
export type ExecutionBackendSetting = "browser" | "server" | "off";

/** What the app can actually do right now. */
export type ExecutionBackendKind = "browser" | "server" | "off";

export interface BackendRunCall {
	conversationId: ObjectId;
	messageId: string;
	toolCallId: string;
	toolUuid: string;
	generationId?: string;
	userId?: ObjectId;
	sessionId?: string;
}

export interface BackendRunFile {
	name: string;
	size: number;
	sha256?: string;
}

export interface BackendRunRequest {
	call: BackendRunCall;
	/** A scheduled run, with nobody's page to answer: a backend must not hand it to the browser. */
	unattended?: boolean;
	/** The client cannot run Python: a backend must not hand the run to it either. */
	noBrowser?: boolean;
	/** Something the model is told with this run's result (why it ran where it did). */
	notice?: string;
	code: string;
	/**
	 * The conversation's files the run may read. The browser backend ignores
	 * this (the page mounts them itself from the stores it already holds); a
	 * server backend has to materialise them before it starts.
	 */
	files?: BackendRunFile[];
	limits: {
		/** The wall-clock limit of one run. */
		runTimeoutMs: number;
		/** How long the parked call waits for an answer before it is given up. */
		deadlineMs: number;
	};
}

export interface BackendRunStarted {
	/** The id the answer arrives under (`resolve`) and the card is keyed by. */
	executionId: string;
	/** When the parked call gives up, absent a pause signal. */
	expiresAt: Date;
}

export type PauseResult =
	{ ok: true; resumeAt: Date } | { ok: false; status: 404 | 409; error: string };

export type ResolveResult =
	| { ok: true; resume: boolean; messageId?: string }
	| { ok: false; status: 404 | 409 | 500; error: string };

/**
 * What a backend provides to `execute_code` and the endpoints around it. A
 * backend owns the whole path from "the model asked to run this" to "the
 * outcome is recorded on the parked call"; callers never branch on which one
 * is configured except through the capability fields.
 */
export interface ExecutionBackend {
	readonly kind: ExecutionBackendKind;
	/** Whether any code execution feature is on (fences, Run buttons, the tool, the prompt). */
	readonly enabled: boolean;
	/** Whether the `execute_code` tool is offered to the model. */
	toolOffered(): boolean;
	/**
	 * Whether a run can happen with nobody watching (a scheduled run). A browser
	 * sandbox needs the person's open page; a server sandbox would not.
	 */
	readonly supportsUnattended: boolean;
	/**
	 * Whether the runner can be paused out from under a pending call (a page in
	 * the background) and so needs `pause` signals to keep the call alive.
	 */
	readonly supportsPause: boolean;
	/** Where the prompt says code runs, as a phrase ("in the person's browser (Pyodide, WebAssembly)"). */
	readonly promptEngine: string;
	/** Start a run for a tool call: park it and hand the code to the runner. */
	startRun(
		request: BackendRunRequest,
		emit: (update: MessageUpdate) => void
	): Promise<BackendRunStarted>;
	/**
	 * Code mode (ADR 0141): run the code now, in the turn, while `bridge` answers its calls to the
	 * conversation's tools, and return its outcome. Unlike `startRun` nothing is parked: the turn
	 * waits on this call, which is how a call that needs approval can hold the run on a live card.
	 * Null when this backend cannot (not a server sandbox, or it cannot be reached before the code
	 * has run): the caller then runs the code the ordinary way, where `tools` raises.
	 */
	runWithTools?(
		request: BackendRunRequest,
		bridge: RunToolServer,
		emit: (update: MessageUpdate) => void,
		executionId?: string
	): Promise<{ executionId: string; outcome: CodeExecutionOutcome } | null>;
	/** The runner is paused (or returning): keep the pending call alive, never shortening it. */
	pause(conversationId: ObjectId, executionId: string): Promise<PauseResult>;
	/** Record the runner's outcome on the pending call and wake the turn. */
	resolve(
		conversationId: ObjectId,
		executionId: string,
		outcome: CodeExecutionOutcome
	): Promise<ResolveResult>;
}

/**
 * Whether Python fences in a chat message run in the person's browser (auto-run and the Run
 * button). Only where code runs in the browser and `execute_code` is not offered: there a fence is
 * the only way to run code in chat. Wherever the tool is offered, code runs through it and a fence
 * is only shown (a model that quotes the snippet it just ran would otherwise run it again, here
 * without the `tools` object code mode gives it). The execution prompt and the client flag
 * (`codeFencesRun` in the feature flags) both read this, so they cannot disagree.
 */
export function chatFencesRun(backend: ExecutionBackend = executionBackend()): boolean {
	return backend.kind !== "off" && !backend.toolOffered();
}

/** The setting as configured, with unknown values read as the default. */
export function parseExecutionSetting(raw: string | undefined | null): ExecutionBackendSetting {
	const value = (raw ?? "").trim().toLowerCase();
	if (value === "" || value === "browser") return "browser";
	if (value === "server" || value === "off") return value;
	logger.warn(
		{ value: raw },
		"[code-execution] CHAT_CODE_EXECUTION must be browser, server or off; using browser"
	);
	return "browser";
}

const offBackend: ExecutionBackend = {
	kind: "off",
	enabled: false,
	toolOffered: () => false,
	supportsUnattended: false,
	supportsPause: false,
	promptEngine: "",
	async startRun() {
		throw new Error("Code execution is off.");
	},
	async pause() {
		return { ok: false, status: 404, error: "Code execution is off." };
	},
	async resolve() {
		return { ok: false, status: 404, error: "Code execution is off." };
	},
};

let fellBack: boolean | null = null;

/** For tests: the fallback is logged when it starts or ends, not per call. */
export function resetExecutionBackendWarning(): void {
	fellBack = null;
}

/**
 * The backend this deployment runs code on, read from the configuration each call. For a reply
 * whose client cannot run Python only the server sandbox counts, where the administrator turned it
 * on, however it is doing: a call that cannot use it fails at once.
 */
export function executionBackend(abilities?: readonly string[]): ExecutionBackend {
	const setting = parseExecutionSetting(appConfig.CHAT_CODE_EXECUTION);
	if (setting === "off") return offBackend;
	if (!runsPython(abilities)) {
		return setting === "server" && sandboxSettings().config ? serverBackend : offBackend;
	}
	if (setting === "server") {
		// Forced to the browser when sandboxes are off or the manager is not answering.
		if (sandboxUsable()) {
			if (fellBack) logger.info("[code-execution] the server sandbox is back: using it");
			fellBack = false;
			return serverBackend;
		}
		// Before the start-up probe has answered, "not usable" only means "not heard yet": run in the
		// browser without calling it a fallback (the probe logs what it finds).
		if (!sandboxHealthKnown() && sandboxSettings().config) return browserBackend;
		if (fellBack !== true) {
			fellBack = true;
			logger.warn(
				"[code-execution] CHAT_CODE_EXECUTION=server, but the sandbox manager is off or not answering " +
					"(see SANDBOX): code runs in the person's browser"
			);
		}
		return browserBackend;
	}
	return browserBackend;
}

/**
 * Whether this deployment is set to run the model's `execute_code` on the server sandbox. It reads
 * the setting, not the moment's health: a short manager outage (when calls fall back to the
 * browser) should not make settings that only apply to the browser runner appear and disappear.
 */
export function serverExecutionConfigured(): boolean {
	return parseExecutionSetting(appConfig.CHAT_CODE_EXECUTION) === "server";
}

/** Logged at boot so a misconfiguration shows once at start, not on someone's first turn. */
export function logExecutionBackendAtBoot(): void {
	// With the server backend and a manager configured, the answer is not known until the first
	// probe finishes: say so now and log the decision after it (`logExecutionBackendDecision`).
	if (
		parseExecutionSetting(appConfig.CHAT_CODE_EXECUTION) === "server" &&
		sandboxSettings().config &&
		!sandboxHealthKnown()
	) {
		logger.info("[code-execution] CHAT_CODE_EXECUTION=server: waiting for the sandbox manager");
		return;
	}
	const backend = executionBackend();
	logger.info({ backend: backend.kind }, "[code-execution] Execution backend");
}
