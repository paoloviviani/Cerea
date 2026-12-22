# Code mode

ADR 0141 (ai-stack), backlog C287. Code run by `execute_code` on the server sandbox can call the
conversation's tools through a `tools` module. User-facing description: `docs/sandboxes.md`. The
admin switch is `CHAT_CODE_MODE` (`src/lib/server/codeMode.ts`).

## Where things are

- Sandbox side: `sandbox/exec-image/cerea_tools.py` (the `tools` module), `bridge.py` (wait helper),
  `execd.py` (run clock that stops while calls wait), `run.py`.
- Chat side: `codeExecution/toolBridge.ts` (`serveBridge`: the file transport), `runTools/` (the run
  tool server of ADR 0166: grant, limits via `withRunBudget`, MCP results), `nestedApproval.ts`,
  `serverBackend.runWithTools`, `sandboxSessions.run({ bridge })` (`bridge` is the run's `RunToolServer`).
- The chat turn and its sub-agents reach their tools through the same grant, in process
  (`runTools/loopTools.ts`, ADR 0166 step 3; `agentLoop/engine.ts` runs a round's calls through the
  policy's `calls.tools`): the grant (`turnGrant`, `subAgentGrant`) first, then `executeToolCalls` with
  the loop's own params. No JSON-RPC, no token, and no call, byte or waiting budget.
- The request and answer files carry MCP JSON-RPC 2.0: `tools/list` and `tools/call` in, a JSON-RPC
  response with an MCP tool result out (`content`, `structuredContent`, `isError`; the failure kind and
  a non-object structured result ride in `_meta`, keys in `runTools/codec.ts` and `cerea_tools.py`,
  changed together). `bridge.py` only frames the line. `tools.call()` for the model's code is unchanged.
- One dispatch path: `executeToolCalls` in `textGeneration/mcp/toolInvocation.ts` builds the
  `NestedTools` given to `execute_code` (`ctx.nestedTools`). A nested call is a normal call with
  `parentUuid` set, so the resolver, enabled set, blocker, approval gate and audit are the turn's own.
- Display: `components/chat/NestedToolCalls.svelte` folds nested calls under the run; failed,
  declined and pending ones stay visible. `utils/nestedToolCalls.ts` removes nested frames from
  what is replayed to the model.

## Rules to keep

- The chat owns the run id; the sandbox's `active` file is never used for attribution.
- A run that uses `tools` is served live in the turn (no park). Everything else parks as before.
- Nested calls never park the turn: an "ask" tool waits on its card inside the run (`codeRun` rows
  are skipped by the approval sweeper and by resume backfill).
- Excluded from nesting: `NESTED_EXCLUDED_TOOLS` in `codeExecution/nestedPolicy.ts`.

## Evaluation

`scripts/code-mode-eval.ts` runs five cases (three where code mode should win, two single calls)
against a fake tracker connector, with `execute_code` offered or not, and reports steps, tokens,
time, correctness and whether code mode was chosen. Local, on demand, never in CI:

    OPENAI_BASE_URL=... OPENAI_API_KEY=... MODEL=... REPEAT=5 node scripts/code-mode-eval.ts

It measures the model's side only; code runs in a local Python process, not the sandbox. The
bridge's real latency is a separate measurement on a deployed stack.

## Server sandbox internals

The manager (`sandbox/src/manager/`) keeps one lease per conversation in the chat process's memory
(`codeExecution/sandboxSessions.ts`), so a second chat replica leases a second sandbox. The image's
exec daemon (`sandbox/exec-image/execd.py`) is a small standard-library program that keeps one
interpreter and returns stdout, stderr, the last value, the error and files; a Jupyter kernel with rich
output would replace it there. Its timers cannot stop a C call that holds the interpreter, so the
in-sandbox client kills the daemon after a grace period and the chat releases the sandbox.

The `tools` module has no network: it writes requests to `/workspace/.bridge/` and the chat answers
through the manager's file API, choosing the run id itself.

Manager API (the chat's client is `src/lib/server/sandbox/client.ts`). All calls but health send
`Authorization: Bearer <token>` and, except `/v1/limits`, `X-Sandbox-Owner`:

| Call                                      | Notes                                                                            |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| `GET /v1/health`                          | no token: status, runtime, `exec`, `sweep`, machines and network state           |
| `GET /v1/limits`                          | per-sandbox defaults, so the chat can tell the model its share                   |
| `POST /v1/leases`                         | `{kind: "exec", owner, conversation?, limits?}`                                  |
| `GET` / `DELETE /v1/leases/:id`           | status, usage; release                                                           |
| `POST /v1/leases/:id/exec`                | `cmd` or `command`, `timeout_seconds`, `cwd`, `env`, `stdin`, `max_output_bytes` |
| `PUT` / `GET /v1/leases/:id/files/<path>` | raw bytes under `/workspace`                                                     |

## Browser sandbox packaging

The Pyodide runtime and wheels are served from `<base>/pyodide/`, generated by
`scripts/sync_pyodide.mjs` and `scripts/sync_pyodide_wheels.mjs` (run before `dev` and `build`). Wheel
filenames are pinned: `micropip` needs a PEP 503 index page per package, which the script writes. The
chat page registers its conversation with the sandbox while it is created, not in an effect, so a code
card already on screen does not start with an empty `/mnt/data`.
