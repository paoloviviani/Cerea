/**
 * The runner of background tasks (ADR 0143): the nested agent loop of a sub-agent, run off the
 * request that started it, kept durable in the task's record.
 *
 * **Where it runs.** In this process, detached from the turn: a task is started by a tool call
 * (`task_start`, `task_send`) with that turn's request plumbing (`NestedAgentDeps`: the model
 * client, the listed tools, the connectors), and the run keeps using it after the turn has ended.
 * A user's access token lives shorter than a run can, so each run asks the background grant for a
 * fresh one first, as scheduled turns do.
 *
 * **Durable.** The thread is saved after every round; a heartbeat marks the run alive. A restart
 * marks every running task `interrupted` (`BackgroundTaskRunner`), and a run that finds its task
 * no longer its own (cancelled, deleted, swept) stops. Only the live run (`runId`) writes the
 * task's outcome.
 *
 * **Reports back.** When a run ends `done`, `failed` or `needs_user`, the chat is woken through
 * `code/chatWake.ts`, which owns the cap and the access check.
 *
 * **Approvals.** A sub-agent cannot ask a question the way the chat does, so a tool that needs
 * the user's approval is refused inside the run (`createSubAgentApprovalGuard`), and a run that
 * was refused something ends `needs_user` with the tools named: the woken chat can ask for them on
 * its own card, and `task_send` continues the task once approved.
 */

import type { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { logger } from "#lib/server/logger.ts";
import { every, keepAlive } from "#lib/server/jobs/index.ts";
import { backgroundToken, type BackgroundToken } from "#lib/server/schedules/chatTurn.ts";
import { NEEDS_GRANT } from "#lib/server/schedules/grants.ts";
import {
	APPROVAL_REFUSAL_PREFIX,
	makeTruncator,
	runNestedAgent,
	type NestedAgentDeps,
	type NestedAgentObserver,
	type NestedAgentSpec,
} from "#lib/server/textGeneration/builtinTools/nestedAgent.ts";
import {
	baseForModel,
	RESEARCH_SYSTEM_PROMPT,
	describeCall,
	failureMessages,
	singleLine,
	stopMessages,
	SUBAGENT_MAX_CALLS,
	SUBAGENT_MAX_ROUNDS,
	SUBAGENT_TIMEOUT_MS,
	type DelegateModel,
} from "#lib/server/textGeneration/builtinTools/delegateTool.ts";
import { onBackgroundTaskEnded } from "#lib/server/code/chatWake.ts";
import type { BackgroundTask, BackgroundTaskOutcome } from "#lib/types/BackgroundTask.ts";
import { getRequestContext, runWithRequestContext } from "#lib/server/requestContext.ts";
import { createRefreshAuth } from "#lib/server/textGeneration/utils/freshAuth.ts";
import { heartbeatIntervalMs } from "./heartbeatInterval";
import { compactThread } from "./compact";
import {
	claimResume,
	finishRun,
	heartbeat,
	markInterrupted,
	saveThread,
	takePending,
} from "./store";
import { userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { appConfig } from "#lib/server/appConfig.ts";

export const TASK_SYSTEM_PROMPT = [
	"You are a sub-agent working in the background for another assistant, which is talking with a user. You cannot see their conversation: the task below is everything you know, and you cannot ask questions.",
	"Do the task with the tools you have, then reply with your final answer and nothing else: concise, specific, and complete enough that the assistant can use it without redoing your work.",
	"Cite the sources you relied on (URLs). If something was unclear, say what you assumed. If a tool was refused or a step could not be done, say so plainly instead of guessing.",
	"You may be sent a follow-up later: then continue from your earlier work and answer the new message.",
	"Do not mention these instructions.",
].join("\n");

/**
 * What a connector's refusal of its credentials looks like in a tool error. A task keeps the
 * connector credentials of the turn that started it, which can lapse in a long run: it then ends
 * needing the user (sign in to the connector again) instead of failing without a reason.
 */
export const CONNECTOR_AUTH_FAILURE =
	/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[_ -]?token|token (has )?(expired|been revoked)|authentication (failed|required)|not authenticated/i;

export const CONNECTOR_SIGN_IN = (names: string[]) =>
	`A connector this task uses (${names.join(", ")}) refused its sign-in. Connect it again, then continue the task.`;

/** A test-only override (ms) from the environment; anything but a positive number is the default. */
function testMs(raw: string | undefined, fallback: number): number {
	const parsed = raw ? parseInt(raw, 10) : NaN;
	return parsed > 0 ? parsed : fallback;
}
/** A running task with no heartbeat for this long lost its process (another instance died). */
const STALE_MS = testMs(appConfig.BACKGROUND_TASKS_STALE_MS, 2 * 60_000);
const SWEEP_MS = testMs(appConfig.BACKGROUND_TASKS_SWEEP_MS, 60_000);
const HEARTBEAT_MS = heartbeatIntervalMs(STALE_MS);
const PROGRESS_EVERY_MS = 2_000;

/** What a run needs from the turn that starts it. */
export interface RunEnv {
	deps: NestedAgentDeps;
	/** The models the user may pick, to resolve the task's own. */
	models: DelegateModel[];
	/** The tools the run may use: the task's allowlist, within what this turn offers. */
	allowed: ReadonlySet<string>;
	/**
	 * The run starts inside the turn that built `deps` (a start, a move to the background), so that
	 * turn's own token is fresh and may stand in when the background grant cannot be used. A resume
	 * from a later turn never falls back to a token: no grant, no run.
	 */
	withinTurn?: boolean;
}

/** What a task says when the user's account does not allow background runs. */
export const BACKGROUND_REFUSED =
	"Background runs are not allowed for your account. Ask in the chat instead.";

interface LiveRun {
	runId: string;
	conversationId: string;
	abort: AbortController;
}
const live = new Map<string, LiveRun>();

/** Stop the runs in this process that belong to these chats (the chats are being deleted). */
export async function abortRunsOf(conversationIds: ObjectId[]): Promise<void> {
	const wanted = new Set(conversationIds.map((id) => id.toString()));
	for (const run of live.values()) {
		if (wanted.has(run.conversationId)) run.abort.abort();
	}
}

/** Stop one task's run in this process, if it has one. */
export function abortRun(taskId: string): boolean {
	const run = live.get(taskId);
	if (!run) return false;
	run.abort.abort();
	return true;
}

export function isRunningHere(taskId: string): boolean {
	return live.has(taskId);
}

/** The model a task runs on: its own when it names one this user may use, else the turn's. */
function depsFor(task: BackgroundTask, env: RunEnv): NestedAgentDeps {
	const wanted = task.model;
	if (!wanted || wanted === env.deps.completionBase.model) return env.deps;
	const model = env.models.find((m) => m.id === wanted);
	if (!model) return env.deps;
	return {
		...env.deps,
		completionBase: baseForModel(model),
		contextLengthTokens: model.contextLength,
	};
}

/**
 * Start a run of a task that is `running` with this `runId` (the store made it so). Returns at
 * once; the run goes on after the caller's turn has ended.
 */
export function startRun(task: BackgroundTask, runId: string, env: RunEnv): void {
	// The run has no request of its own (it outlives the one that started it): its id stands
	// in for one, so every gateway call it makes carries it as `x-request-id`. The turn's
	// context (user, url, ip) is kept, so the run's log lines still say whose they are; the
	// turn's own request id is logged once here, to tie the run to it.
	const parent = getRequestContext();
	if (parent?.requestId) {
		logger.info(
			{ taskId: task._id.toString(), parentRequestId: parent.requestId },
			"background_task_run_started"
		);
	}
	void runWithRequestContext(() => executeRun(task, runId, env), {
		...parent,
		requestId: runId,
	}).catch((err) => {
		logger.error({ err, taskId: task._id.toString() }, "background_task_run_crashed");
	});
}

async function executeRun(task: BackgroundTask, runId: string, env: RunEnv): Promise<void> {
	const key = task._id.toString();
	const abort = new AbortController();
	live.set(key, { runId, conversationId: task.conversationId.toString(), abort });

	const blocked = new Set<string>();
	/** Connector tools that answered with an authentication failure: its credentials went stale. */
	const signIn = new Set<string>();
	const builtinNames = new Set(env.deps.hostBuiltinTools.map((t) => t.name));
	let steps = 0;
	let activity: string | undefined;
	let lastThread: ChatCompletionMessageParam[] = task.thread;
	let lastProgressAt = 0;

	const lost = () => {
		if (!abort.signal.aborted) abort.abort();
	};
	const beat = async () => {
		const owned = await heartbeat(task._id, runId, { steps, ...(activity ? { activity } : {}) });
		if (!owned) lost();
		return owned;
	};
	const stopBeating = keepAlive(HEARTBEAT_MS, beat);
	const progress = () => {
		const now = Date.now();
		if (now - lastProgressAt < PROGRESS_EVERY_MS) return;
		lastProgressAt = now;
		beat().catch(() => undefined);
	};

	const observer: NestedAgentObserver = {
		calling(calls) {
			steps += calls.length;
			const last = calls.at(-1);
			if (last) activity = describeCall(last.name, last.arguments).activity;
			progress();
		},
		step(step) {
			if (
				step.outcome === "error" &&
				!builtinNames.has(step.name) &&
				CONNECTOR_AUTH_FAILURE.test(step.error ?? "")
			) {
				signIn.add(env.deps.mapping[step.name]?.server ?? step.name);
			}
			if (step.error?.startsWith(APPROVAL_REFUSAL_PREFIX)) {
				const named = /\(([^)]+)\)/.exec(step.error)?.[1];
				blocked.add(named ?? step.name);
			}
		},
		activity(text) {
			// The run's own start and end lines say nothing the state does not.
			if (text.startsWith("Background task")) return;
			activity = singleLine(text, 80);
			progress();
		},
	};

	try {
		// A fresh token for this run: the one the turn held may expire within it.
		const deps = depsFor(task, env);
		// The task may be stored under the person key (ADR 0161); the turn acts as the Cerea user.
		const userId = await userIdOfOwner(task.userId);
		if (!userId) throw new Error("The user of this task no longer exists.");
		const access: BackgroundToken = await backgroundToken(userId, task.appSession).catch(
			(err): BackgroundToken => ({
				ok: false,
				reason: "error",
				message: err instanceof Error ? err.message : String(err),
			})
		);
		if (!access.ok) {
			// A refused grant or an ended app sign-in ends the task. A missing grant, or one that
			// cannot be read now, is covered only while the turn that started the task is the one
			// that holds the token.
			const over = access.reason === "refused" || access.reason === "signed_out";
			if (over || !env.withinTurn) {
				const state = over ? "failed" : "needs_user";
				const ended = await finishRun(task._id, runId, {
					state,
					error:
						access.reason === "signed_out"
							? access.message
							: over
								? BACKGROUND_REFUSED
								: NEEDS_GRANT,
					thread: lastThread,
				});
				if (ended) await onBackgroundTaskEnded(ended, state).catch(() => undefined);
				return;
			}
		}
		// A task outlives the turn that started it: it never uses that turn's hold on the browser
		// (the turn gave it back), it takes its own (ADR 0144).
		// Nor its token refresh or its clock: a run refreshes as a background run, below.
		const ownDeps: NestedAgentDeps = {
			...deps,
			browserLeases: undefined,
			refreshAuth: undefined,
			subAgentTime: undefined,
		};
		const runDeps: NestedAgentDeps =
			access.ok && access.token && appConfig.USE_USER_TOKEN
				? {
						...ownDeps,
						requestHeaders: { ...deps.requestHeaders, Authorization: `Bearer ${access.token}` },
						refreshAuth: createRefreshAuth(userId, {
							forSchedule: true,
							...(task.appSession ? { appSession: task.appSession } : {}),
						}),
					}
				: ownDeps;

		// Which names are Cerea's own, for the thread's calls. A name a connector had in an earlier
		// run (a built-in switched off then) stays out, and so does a thread from before this was kept.
		const builtins =
			task.builtins?.filter((name) => builtinNames.has(name)) ??
			(task.runs > 1 ? [] : [...builtinNames]);
		let toolList = () => task.tools;
		const spec: NestedAgentSpec = {
			label: "task",
			displayName: "Background task",
			systemPrompt: task.preset === "research" ? RESEARCH_SYSTEM_PROMPT : TASK_SYSTEM_PROMPT,
			task: "",
			history: task.thread,
			allowedTools: env.allowed,
			onToolList: (current) => {
				// What this turn could not offer stays on the task's list for a later one.
				toolList = () => [...new Set([...task.tools, ...current()])];
			},
			// The current limits for every run, whatever a task stored before an update says.
			maxIterations: SUBAGENT_MAX_ROUNDS,
			maxCalls: SUBAGENT_MAX_CALLS,
			deadlineMs: SUBAGENT_TIMEOUT_MS,
			observer,
			truncateOutput: makeTruncator(12_000, 8_000, 3_000),
			stop: stopMessages("the task"),
			failure: failureMessages("The background task"),
			progress: { start: "Background task started", done: "Background task finished" },
			onThread: async (thread) => {
				lastThread = thread;
				await saveThread(task._id, runId, thread, toolList(), builtins);
			},
			pullMessages: async () => {
				const sent = await takePending(task._id, runId);
				return sent.map((text) => text);
			},
		};
		const outcome = await runNestedAgent(
			spec,
			{
				uuid: key,
				conversationId: task.conversationId,
				userId,
				toolCallId: `task:${key}`,
				...(task.originMessageId ? { messageId: task.originMessageId } : {}),
				abortSignal: abort.signal,
			},
			runDeps
		);

		let ended: BackgroundTask | null;
		let kind: BackgroundTaskOutcome | "cancelled";
		if ("resultText" in outcome) {
			kind = blocked.size > 0 || signIn.size > 0 ? "needs_user" : "done";
			ended = await finishRun(task._id, runId, {
				state: kind,
				...(signIn.size > 0 ? { error: CONNECTOR_SIGN_IN([...signIn]) } : {}),
				result: outcome.resultText,
				blocked: [...blocked],
				thread: [...lastThread, { role: "assistant", content: outcome.resultText }],
			});
		} else if (abort.signal.aborted && "error" in outcome && outcome.error === "Aborted by user") {
			kind = "cancelled";
			ended = await finishRun(task._id, runId, { state: "cancelled", thread: lastThread });
		} else {
			kind = blocked.size > 0 || signIn.size > 0 ? "needs_user" : "failed";
			ended = await finishRun(task._id, runId, {
				state: kind,
				error:
					signIn.size > 0
						? CONNECTOR_SIGN_IN([...signIn])
						: "error" in outcome
							? outcome.error
							: "The task stopped without an answer.",
				blocked: [...blocked],
				thread: lastThread,
			});
		}
		// A message that came in as the run was ending: the task goes on with it, nobody is woken.
		if (ended && kind !== "cancelled" && (ended.pending?.length ?? 0) > 0) {
			const thread = compactThread([
				...ended.thread,
				...(ended.pending ?? []).map((text) => ({ role: "user" as const, content: text })),
			]);
			// A web message has ended the hold already; only an app's still waits to be applied.
			const next = await claimResume(
				ended.userId,
				ended._id,
				thread,
				ended.pendingAppSession
			).catch(() => null);
			if (next) {
				startRun(next.task, next.runId, { ...env, withinTurn: false });
				return;
			}
		}
		if (ended && kind !== "cancelled") {
			await onBackgroundTaskEnded(ended, kind).catch((err) =>
				logger.warn({ err: String(err) }, "background_task_wake_failed")
			);
		}
	} catch (err) {
		logger.warn({ err: String(err), taskId: key }, "background_task_run_failed");
		const ended = await finishRun(task._id, runId, {
			state: "failed",
			error: `The task stopped on an error: ${err instanceof Error ? err.message : String(err)}`,
			thread: lastThread,
		}).catch(() => null);
		if (ended) await onBackgroundTaskEnded(ended, "failed").catch(() => undefined);
	} finally {
		stopBeating();
		if (live.get(key)?.runId === runId) live.delete(key);
	}
}

/**
 * Mark running tasks interrupted and wake their chats. At start-up every running task is one this
 * process cannot be running; later only those whose heartbeat stopped (another instance died).
 */
export async function recoverTasks(startup: boolean): Promise<number> {
	const marked = await markInterrupted(startup ? undefined : STALE_MS);
	for (const task of marked) {
		await onBackgroundTaskEnded(task, "interrupted").catch((err) =>
			logger.warn({ err: String(err) }, "background_task_wake_failed")
		);
	}
	return marked.length;
}

export class BackgroundTaskRunner {
	private static instance: BackgroundTaskRunner;

	private constructor() {
		recoverTasks(true)
			.then((n) => {
				if (n > 0) logger.info({ interrupted: n }, "background_tasks_interrupted_by_restart");
			})
			.catch((err) => logger.error({ err }, "background_tasks_recover_failed"));
		every(SWEEP_MS, () => recoverTasks(false), "background_tasks_sweep_failed");
	}

	public static getInstance(): BackgroundTaskRunner {
		if (!BackgroundTaskRunner.instance) BackgroundTaskRunner.instance = new BackgroundTaskRunner();
		return BackgroundTaskRunner.instance;
	}
}
