/**
 * The chat's end of code mode's tools relay (ADR 0141): serves the `tools` module of a code run in a
 * server sandbox.
 *
 * The sandbox has no network, so the module writes each request as a file in the sandbox's bridge
 * folder and waits for an answer file. This side asks the sandbox, through the manager's exec and
 * file routes, for the next request (one `bridge.py wait` command that returns as soon as a request
 * is there, so nothing polls over HTTP), has the handler answer it, and writes the answer back.
 * Nothing here knows what a tool is: the request and the answer files carry MCP JSON-RPC
 * (`tools/list`, `tools/call`, ADR 0166), which the run's tool server (`runTools/`) answers with the
 * chat's own tool-call path. The file transport is the only part that is specific to the sandbox.
 *
 * - **Attribution.** The chat makes the run id and tells the daemon; a request is read only under
 *   that id, so the run is whoever the chat started it for, whatever the code writes.
 * - **Overlap.** Up to `MAX_IN_FLIGHT` calls are served at once (the manager allows four commands
 *   at a time on a sandbox: the run itself, one waiting for a request, two writing answers).
 * - **Limits** are the grant's (`runTools/budget.ts`): calls, bytes returned and time spent waiting.
 *   Hitting one is an exception in the code, never a silent cut.
 */

import { randomUUID } from "node:crypto";
import { SandboxError, type SandboxExecResult } from "#lib/server/sandbox/client.ts";
import {
	MAX_CALLS_PER_RUN,
	MAX_RESULT_BYTES,
	MAX_RUN_RESULT_BYTES,
	MAX_RUN_WAIT_MS,
	withRunBudget,
} from "#lib/server/runTools/budget.ts";
import type { RunToolServer } from "#lib/server/runTools/server.ts";
import type {
	RunToolFailureKind,
	RunToolOutcome,
	RunToolSource,
	RunToolView,
} from "#lib/server/runTools/outcome.ts";
import type { SandboxApi } from "./sandboxSessions";

export {
	MAX_CALLS_PER_RUN,
	MAX_RESULT_BYTES,
	MAX_RUN_RESULT_BYTES,
	MAX_RUN_WAIT_MS,
	withRunBudget,
};

export const BRIDGE_DIR = ".bridge";
const BRIDGE_ABS = `/workspace/${BRIDGE_DIR}`;
/** Calls served at once; the answers are written two at a time (see `serveBridge`). */
export const MAX_IN_FLIGHT = 4;
const MAX_WRITES = 2;
/** One request may be this large (the manager cuts what a command prints at 1 MiB). */
export const MAX_REQUEST_BYTES = 1_000_000;
/** The extra time the run's own command is given for that waiting. */
export const BRIDGE_EXEC_EXTRA_SECONDS = Math.ceil(MAX_RUN_WAIT_MS / 1000);
const WAIT_SECONDS = 20;

export type BridgeFailureKind = RunToolFailureKind;
export type BridgeToolView = RunToolView;
export type BridgeCallOutcome = RunToolOutcome;
/** The run's end of the existing tool-call path, which the run's tool server wraps. */
export type BridgeHandler = RunToolSource;

export interface BridgeRelay {
	/** The run's id, which the daemon is told. */
	runId: string;
	/** Ends the relay: the run is over. Aborts calls still waiting and returns when it is quiet. */
	stop(): Promise<void>;
}

export interface ServeBridgeOptions {
	api: Pick<SandboxApi, "exec" | "putFile">;
	leaseId: string;
	owner: string;
	/** The run's tool server: the files carry its JSON-RPC. */
	server: RunToolServer;
	runId?: string;
	/** Test hook: how long the loop waits for a request each time. */
	waitSeconds?: number;
}

function encodeAnswer(message: unknown): Uint8Array {
	return Buffer.from(JSON.stringify(message), "utf8");
}

/** The request file's one line, as a JSON-RPC message; anything else is answered as unreadable. */
function parseRequest(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return null;
	}
}

export async function serveBridge(options: ServeBridgeOptions): Promise<BridgeRelay> {
	const { api, leaseId, owner, server } = options;
	const runId = options.runId ?? randomUUID().replace(/-/g, "");
	const waitSeconds = options.waitSeconds ?? WAIT_SECONDS;
	let stopped = false;
	const abort = new AbortController();

	await api.exec(
		leaseId,
		{
			cmd: ["sh", "-c", `rm -rf ${BRIDGE_ABS} && mkdir -p ${BRIDGE_ABS}`],
			timeoutSeconds: 10,
		},
		owner
	);
	await api.putFile(leaseId, `${BRIDGE_DIR}/active`, Buffer.from(runId), owner);

	const inFlight = new Set<Promise<void>>();
	let writing = 0;
	const writeWaiters: Array<() => void> = [];
	const writeAnswer = async (n: number, body: Uint8Array) => {
		while (writing >= MAX_WRITES) await new Promise<void>((r) => writeWaiters.push(r));
		writing += 1;
		try {
			await api.putFile(leaseId, `${BRIDGE_DIR}/res-${runId}-${n}.json`, body, owner);
		} catch {
			/* the sandbox is gone: the run's own command reports it */
		} finally {
			writing -= 1;
			writeWaiters.shift()?.();
		}
	};

	/**
	 * The server matches answers to requests by id, and the code writes the ids: two request files may
	 * carry the same one. So the server is handed the file number, which is unique, and the caller's
	 * own id goes back on the answer.
	 */
	async function answer(request: unknown, n: number): Promise<Uint8Array> {
		const asked = request as { id?: unknown } | null;
		const hasId =
			typeof request === "object" &&
			request !== null &&
			(typeof asked?.id === "number" || typeof asked?.id === "string");
		const reply = await server.handle(hasId ? { ...(request as object), id: n } : request, {
			signal: abort.signal,
		});
		if (!reply) {
			return encodeAnswer({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32600, message: "the request needs an answer" },
			});
		}
		return encodeAnswer(hasId ? { ...reply, id: asked?.id } : reply);
	}

	const loop = (async () => {
		let n = 1;
		let failures = 0;
		while (!stopped) {
			while (inFlight.size >= MAX_IN_FLIGHT) await Promise.race(inFlight);
			let result: SandboxExecResult;
			try {
				result = await api.exec(
					leaseId,
					{
						cmd: ["python", "/opt/execd/bridge.py", "wait", runId, String(n), String(waitSeconds)],
						timeoutSeconds: waitSeconds + 10,
						maxOutputBytes: MAX_REQUEST_BYTES + 1024,
					},
					owner
				);
			} catch (err) {
				if (stopped) break;
				// The sandbox is gone (the run's command reports that), or busy for a moment.
				if (err instanceof SandboxError && (err.status === 404 || err.status === 410)) break;
				failures += 1;
				if (failures > 20) break;
				await new Promise((r) => setTimeout(r, 200));
				continue;
			}
			failures = 0;
			if (result.exit_code === 3) continue; // nothing yet
			if (result.exit_code !== 0) break; // 4: the run is over
			const mine = n;
			n += 1;
			const request = parseRequest(result.stdout.trim());
			const work = (async () => {
				await writeAnswer(mine, await answer(request, mine));
			})();
			inFlight.add(work);
			void work.finally(() => inFlight.delete(work));
		}
	})();

	return {
		runId,
		async stop() {
			stopped = true;
			// The marker goes first: the waiting command and any call waiting in the code see the run end.
			await api
				.exec(leaseId, { cmd: ["rm", "-f", `${BRIDGE_ABS}/active`], timeoutSeconds: 10 }, owner)
				.catch(() => undefined);
			abort.abort();
			await loop.catch(() => undefined);
			await Promise.allSettled([...inFlight]);
		},
	};
}
