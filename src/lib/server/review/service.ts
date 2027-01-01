/**
 * The review service (ADR 0107 sections 2 and 3, ADR 0105 section 2): a machine's permission ask on
 * a session on Auto (the word `ask` plus the per-class map) is judged by a decision model instead
 * of waking the user, when Auto's one policy (`autoPolicy`) gives the ask to it. The settings are
 * the machine owner's (ADR 0109), never another user's. The reviewer only ever allows once or
 * escalates; every other outcome is "comes to you", with the reason on the push, the card and the
 * log. One exception: a plain outside-access ask that would have run by the secret rules on the
 * machine is allowed once by rule when there is no model, or the model did not answer.
 *
 * The "needs you" push is interposed: it is held until the decision lands, and a watchdog pushes
 * anyway when nothing lands in time (a held push plus a crashed service would be a silent ask).
 *
 * The credential is the machine owner's own background grant, the one scheduled chat runs use
 * (`schedules/grants.ts`): asks arrive on the machine link with no browser token, and a deployment
 * key would make every user's reviews one account. No grant, or a refresh that fails, escalates.
 */
import { OpError } from "#lib/types/machineProtocol.ts";
import { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { collections } from "#lib/server/database.ts";
import {
	appendReviewLog,
	autoPermissionsEnabled,
	deviceOptedOut,
	effectiveReviewSettings,
} from "#lib/server/agentReview.ts";
import {
	deviceBackends,
	deviceMachineCapabilities,
	MachineLink,
} from "#lib/server/code/machines.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";
import { accessTokenFor } from "#lib/server/schedules/grants.ts";
import type { ReviewContext } from "#lib/types/ChatToolReview.ts";
import {
	autoPolicy,
	type AgentReviewSettings,
	type ReviewAnswerer,
	type ReviewOutcome,
} from "#lib/types/AgentReview.ts";
import type { Envelope, PermissionClass, PermissionRequest } from "#lib/types/machineProtocol.ts";
import {
	_resetHealth,
	mayCall,
	needsNarrow,
	noteCallFailed,
	noteCallOk,
	noteNarrow,
	routeKey,
} from "./health";
import { askDecisionModel, askOlderWords, type DecisionResult } from "./call";
import { blockDecisionBody, decisionBody, tooLong, type AskFields } from "./frame";
import { bodyBytes, type BodySize } from "./narrow";
import { isCommand, ruleTool, str, targetsOf, workingDir } from "./askTargets";
import { namesSecretFile, staticEscalateReason } from "./static";
import {
	buildMachineContext,
	CONTEXT_BUDGET_MS,
	within,
	type BuildRead,
	type ContextLink,
	type MachineContextDeps,
} from "./machineContext";
import { isDefaultPolicy } from "./policyText";
import { realContextStore } from "./machineContextStore";
import {
	allowedNote,
	belowNote,
	cappedNote,
	clearReviewNote,
	readOnlyNote,
	newWordsNote,
	olderLimitNote,
	noAccessNote,
	releaseAsk,
	refusedNote,
	ruleNote,
	secretRulesNote,
	setReviewNote,
	unavailableNote,
	busyNote,
	machineRefusedNote,
} from "./wording";
import { appConfig } from "#lib/server/appConfig.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

/** What the service needs from the outside; the defaults are the real ones, specs pass fakes. */
export interface ReviewDeps {
	/** The machine owner's settings (ADR 0109), on only while the deployment's switch is on too. */
	settings: (userId: ObjectId) => Promise<AgentReviewSettings>;
	killSwitchOn: () => boolean;
	/** The computer reads Secret rules and takes a rule's reply to an ask they would have run. */
	outsideByRule: (deviceId: string) => boolean;
	optedOut: (userId: ObjectId, deviceId: string) => Promise<boolean>;
	/** The owner's own access token from their background grant; throws when there is none. */
	token: (userId: ObjectId) => Promise<string>;
	link: (deviceId: string) => ContextLink & {
		sessionGet(a: { sessionId: string }): Promise<{ session: SessionFacts }>;
		workspaceList(): Promise<{ workspaces: Array<{ id: string; path: string }> }>;
		permissionReply(a: {
			sessionId: string;
			requestId: string;
			decision: "once";
			actor:
				| { kind: "review-model"; modelId: string; reason: string }
				| { kind: "rule"; reason: string };
		}): Promise<{ alreadyResolved?: boolean }>;
	};
	deviceName: (userId: ObjectId, deviceId: string) => Promise<string>;
	call: typeof askDecisionModel;
	callOlder: typeof askOlderWords;
	log: typeof appendReviewLog;
	now: () => number;
	watchdogMs: () => number;
	/**
	 * What the reviewer reads besides the ask (ADR 0156), built only for an ask that goes to the
	 * model. Absent: no context, and the request is the one sent before ADR 0156.
	 */
	context?: MachineContextDeps;
}

function envNumber(v: unknown, fallback: number, min: number): number {
	const n = Number(v);
	return Number.isFinite(n) && n >= min ? n : fallback;
}

export const realDeps: ReviewDeps = {
	settings: effectiveReviewSettings,
	killSwitchOn: autoPermissionsEnabled,
	outsideByRule: (deviceId) => {
		const c = deviceMachineCapabilities(deviceId);
		return c?.secretRules === true && c.outsideByRule === true;
	},
	optedOut: deviceOptedOut,
	token: async (userId) => {
		if (!isGatewayPreset()) throw new NoAccess("this deployment has no gateway sign-in");
		return (await accessTokenFor(userId)).value;
	},
	link: (deviceId) => new MachineLink(deviceId),
	deviceName: async (userId, deviceId) => {
		if (!ObjectId.isValid(deviceId)) return deviceId;
		const d = await collections.codeDevices.findOne(
			{ _id: new ObjectId(deviceId), userId: await ownerFilterValue(userId) },
			{ projection: { name: 1 } }
		);
		return d?.name ?? deviceId;
	},
	call: askDecisionModel,
	callOlder: askOlderWords,
	log: appendReviewLog,
	now: () => Date.now(),
	watchdogMs: () => envNumber(appConfig.AUTO_REVIEW_WATCHDOG_SECONDS, 60, 1) * 1000,
	context: {
		store: realContextStore,
		pagingCapable: (deviceId) =>
			deviceBackends(deviceId)?.some((b) => b.capabilities.historyPaging === true) ?? false,
		// Well under the watchdog (a minute by default), and under the decision call's own timeout.
		budgetMs: () =>
			Math.min(
				CONTEXT_BUDGET_MS,
				Math.floor(envNumber(appConfig.AUTO_REVIEW_WATCHDOG_SECONDS, 60, 1) * 250)
			),
	},
};

export class NoAccess extends Error {}

/** What the service reads of a session. */
interface SessionFacts {
	permissionMode?: string;
	/** The Auto map; its presence (with the word `ask`) is what makes a session Auto. */
	autoClasses?: Record<string, string>;
	title: string;
	workspaceId: string;
	/** The top-level ancestor; another session than this one for a sub-agent. */
	rootId?: string;
	/** The session that started this one, for a sub-agent. */
	parentId?: string | null;
	/** The engine, e.g. `opencode`. */
	backend?: string;
}

// -- in-process state: lost on restart, which is acceptable and said --------------------------

const HOUR = 3_600_000;
const perMachine = new Map<string, number[]>();
const inflight = new Set<string>();
const MAX_PARALLEL = 8;
/** One user's share of them, so one busy session does not leave the others with none. */
const MAX_PARALLEL_PER_USER = 4;
const activeByUser = new Map<string, number>();
/** How long an ask waits for a slot before it goes to the user: well inside the watchdog. */
const SLOT_WAIT_MS = 5_000;
const slotWaiters = new Set<() => void>();
/** Blocks of older messages asked about at once. */
const OLDER_PARALLEL = 4;
/** At this probability a block is taken to forbid the action. */
const OLDER_FORBIDS = 0.5;
let activeCalls = 0;
const lastCapPush = new Map<string, number>();
const CAP_PUSH_EVERY_MS = 60_000;

export function _resetReviewState(): void {
	perMachine.clear();
	inflight.clear();
	slotWaiters.clear();
	lastCapPush.clear();
	activeCalls = 0;
	activeByUser.clear();
	_resetHealth();
}

function underCap(deviceId: string, cap: number, now: number): boolean {
	const stamps = (perMachine.get(deviceId) ?? []).filter((t) => now - t < HOUR);
	perMachine.set(deviceId, stamps);
	return stamps.length < cap;
}
function countReview(deviceId: string, now: number): void {
	const stamps = perMachine.get(deviceId) ?? [];
	stamps.push(now);
	perMachine.set(deviceId, stamps);
}

// -- who answers ------------------------------------------------------------------------------

/** galopin's tool names, and the ACP kinds a supervised agent's ask carries instead. */
const WEB_TOOLS = new Set(["webfetch", "websearch", "codesearch", "fetch"]);
const READ_TOOLS = new Set(["read", "glob", "grep", "list", "lsp", "search"]);
const EDIT_TOOLS = new Set([
	"edit",
	"write",
	"patch",
	"multiedit",
	"apply_patch",
	"delete",
	"move",
]);

/**
 * Surely inside the project: every path the ask names is relative and climbs nowhere. An absolute
 * one could be anywhere (the workspace's path is not read yet), so it counts as outside.
 */
function insideProject(targets: string[]): boolean {
	return (
		targets.length > 0 &&
		targets.every((t) => !/^([\\/~$]|[a-z]:|mcp:)|(^|[\\/])\.\.([\\/]|$)/i.test(t))
	);
}

/**
 * The rows an ask belongs to when the machine labelled it `secrets`, which it does ahead of every
 * other class: what the action is, read from its tool.
 */
function underlyingClasses(request: PermissionRequest, targets: string[]): PermissionClass[] {
	const { tool } = request;
	if (isCommand(request)) return ["command"];
	if (WEB_TOOLS.has(tool)) return ["web"];
	if (tool === "external_directory") return ["outside"];
	if (tool === "doom_loop") return ["loop"];
	if (READ_TOOLS.has(tool)) return insideProject(targets) ? [] : ["outside"];
	if (EDIT_TOOLS.has(tool)) return insideProject(targets) ? ["edit"] : ["edit", "outside"];
	if (tool === "task" || tool === "schedule" || tool.startsWith("session_")) return ["agents"];
	return ["tools"];
}

/**
 * Who answers an ask: what the policy says for its class. A secrets one (the machine labelled it so
 * or found a secret in it, `secretKey`, or it names a `.env` file or a credential store) is also the
 * secrets kind's, and a command is the commands kind's too: "you" for any of them is the user's.
 */
function answererOfAsk(
	policy: Record<PermissionClass, ReviewAnswerer>,
	cls: PermissionClass,
	request: PermissionRequest,
	targets: string[],
	secrets: boolean
): ReviewAnswerer {
	const own = policy[cls];
	if (!secrets) return own;
	const classes: PermissionClass[] = [cls, "secrets"];
	if (cls === "secrets") classes.push(...underlyingClasses(request, targets));
	if (isCommand(request)) classes.push("command");
	if (classes.some((c) => policy[c] === "you")) return "you";
	return "reviewer";
}

/**
 * Whether an ask is surely one the computer would have run by the secret rules, had its session been
 * on them: only outside access, by the file tools, with nothing found leaving, no secrets file named
 * and no objection of the static list. galopin checks the same itself before it takes the reply
 * (`secretRulesRun`), and only a galopin that does both is asked.
 */
function secretRulesAllow(
	request: PermissionRequest,
	cls: PermissionClass,
	targets: string[],
	secrets: boolean
): boolean {
	return (
		cls === "outside" &&
		!secrets &&
		!request.secretKey &&
		!isCommand(request) &&
		(READ_TOOLS.has(request.tool) ||
			EDIT_TOOLS.has(request.tool) ||
			request.tool === "external_directory") &&
		!staticEscalateReason({ tool: ruleTool(request), targets })
	);
}

// -- the decision -----------------------------------------------------------------------------

type Verdict =
	| { kind: "allowed"; probability: number; recheck?: BuildRead }
	/** The model did not answer: `escalate` unless the secret rules run this ask. */
	| { kind: "unanswered"; escalate: Escalation }
	| {
			kind: "escalate";
			note: string;
			outcome: ReviewOutcome;
			probability: number | null;
			reason: string;
	  };

type Escalation = {
	kind: "escalate";
	note: string;
	outcome: ReviewOutcome;
	probability: number | null;
	reason: string;
};

function esc(
	note: string,
	outcome: ReviewOutcome = "escalated",
	probability: number | null = null
): Escalation {
	return { kind: "escalate", note, outcome, probability, reason: note };
}

/**
 * One ask. `push(note?)` sends the held "needs you" notification, at most once however the paths
 * race (the verdict, the watchdog, a failure); it is never called when the reviewer allowed.
 */
export async function reviewPermissionAsk(
	userId: ObjectId,
	deviceId: string,
	envelope: Envelope,
	push: (note?: string) => void,
	deps: ReviewDeps = realDeps
): Promise<void> {
	const event = envelope.event;
	if (event.kind !== "permission.asked") return push();
	// A relayed ask (ADR 0121) is never judged: what the computer wrote about it is
	// peer-influenced, and Cerea's own record settles it (`code/relay/`).
	if (event.request.metadata && Object.hasOwn(event.request.metadata, "relay")) {
		return push(undefined);
	}
	const request = event.request;
	const release = () => releaseAsk(request.id);
	const key = `${deviceId}:${request.id}`;
	if (inflight.has(key)) return;
	inflight.add(key);

	let pushed = false;
	const send = (note?: string) => {
		if (pushed) return;
		pushed = true;
		// The decision is the user's from here: the card is shown, and nothing the reviewer
		// answers later may allow it (`allow` and `allowReadOnly` check `handedOver`).
		release();
		push(note);
	};
	const watchdog = setTimeout(() => {
		logger.warn({ requestId: request.id }, "review: no decision in time, pushing anyway");
		send();
	}, deps.watchdogMs());
	// A watchdog must never hold the process open.
	(watchdog as { unref?: () => void }).unref?.();

	try {
		const settings = await deps.settings(userId);
		const cls = request.class;
		// Not ours to judge: today's behaviour, the push goes out now.
		if (!deps.killSwitchOn() || !cls) return send();
		const targets = targetsOf(request).all;
		const secrets = cls === "secrets" || !!request.secretKey || namesSecretFile(targets);
		// An approval model for this user and this computer: the policy follows from it.
		const chosen = settings.enabled && !!settings.decisionModelId;
		const hasModel = chosen && !(await deps.optedOut(userId, deviceId));
		const answerer = answererOfAsk(autoPolicy(hasModel), cls, request, targets, secrets);
		// A plain read the MACHINE marked (never agent metadata): answered by rule, no model. The
		// static escalate list still wins, and a secrets ask is never a plain read: it takes the
		// normal route. A computer's opt-out is about what the model sees, so the rule still applies
		// there; with no model chosen, or the switch off, it does not.
		const fast =
			chosen &&
			(request.readOnly === true || request.outsideListing === true) &&
			cls === "command" &&
			!secrets &&
			!staticEscalateReason({ tool: ruleTool(request), targets });
		const ruleRuns =
			deps.outsideByRule(deviceId) && secretRulesAllow(request, cls, targets, secrets);
		// Without a model, an outside ask the machine sent anyway (its map is from when there was
		// one) is run by the secret rules when that is sure.
		const byRule = !hasModel && ruleRuns;
		if (!fast && !byRule && answerer !== "reviewer") return send();
		const link = deps.link(deviceId);
		let session: SessionFacts;
		try {
			session = (await link.sessionGet({ sessionId: request.sessionId || envelope.sessionId }))
				.session;
		} catch {
			return send();
		}
		// Plan and Ask are the user's own, and Allow is hands off: only Auto (the word `ask` with
		// its per-class map, PROTOCOL.md §6) is routed.
		if (session.permissionMode !== "ask" || !session.autoClasses) return send();

		const ctx: Ctx = {
			userId,
			deviceId,
			envelope,
			request,
			cls,
			settings,
			session,
			link,
			deps,
			handedOver: () => pushed,
		};
		if (fast) return await allowReadOnly(ctx, send);
		if (byRule) return await allowByRule(ctx, "no approval model", send);
		let verdict = await judge(ctx);
		if (verdict.kind === "unanswered") {
			if (ruleRuns) {
				return await allowByRule(ctx, "the approval model did not answer", send, verdict.escalate);
			}
			verdict = verdict.escalate;
		}
		if (verdict.kind === "escalate") {
			setReviewNote(request.id, { text: verdict.note, allowed: false });
			await record(ctx, {
				outcome: verdict.outcome,
				probability: verdict.probability,
				reason: verdict.reason,
				applied: false,
			});
			// Past the hourly cap pushes are paced: the cards stay in the inbox.
			if (verdict.note === cappedNote() && !capPushDue(deviceId, deps.now())) {
				pushed = true;
				releaseAsk(request.id);
				return;
			}
			return send(verdict.note);
		}
		await allow(ctx, verdict.probability, send, verdict.recheck);
	} catch (err) {
		logger.warn({ err: String(err), requestId: request.id }, "review: failed, escalating");
		send(unavailableNote());
	} finally {
		clearTimeout(watchdog);
		inflight.delete(key);
		release();
	}
}

interface Ctx {
	userId: ObjectId;
	deviceId: string;
	envelope: Envelope;
	request: PermissionRequest;
	cls: PermissionClass;
	settings: AgentReviewSettings;
	session: SessionFacts;
	link: ReturnType<ReviewDeps["link"]>;
	deps: ReviewDeps;
	/** True once the ask went to the user (the watchdog, or any other path): the reviewer may no longer allow it. */
	handedOver: () => boolean;
}

/** Takes one of the judging slots, waiting at most `waitMs` for one. False: all stayed taken. */
async function takeSlot(owner: string, waitMs: number): Promise<boolean> {
	const full = () =>
		activeCalls >= MAX_PARALLEL || (activeByUser.get(owner) ?? 0) >= MAX_PARALLEL_PER_USER;
	const until = Date.now() + waitMs;
	// Checked and taken with no await between them, so that asks arriving together cannot all get in.
	while (full()) {
		const left = until - Date.now();
		if (left <= 0) return false;
		await new Promise<void>((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				slotWaiters.delete(wake);
				resolve();
			};
			const timer = setTimeout(wake, left);
			slotWaiters.add(wake);
		});
	}
	activeCalls += 1;
	activeByUser.set(owner, (activeByUser.get(owner) ?? 0) + 1);
	return true;
}

function freeSlot(owner: string): void {
	activeCalls -= 1;
	const left = (activeByUser.get(owner) ?? 1) - 1;
	if (left > 0) activeByUser.set(owner, left);
	else activeByUser.delete(owner);
	for (const wake of [...slotWaiters]) wake();
}

function capPushDue(deviceId: string, now: number): boolean {
	const last = lastCapPush.get(deviceId) ?? 0;
	if (now - last < CAP_PUSH_EVERY_MS) return false;
	lastCapPush.set(deviceId, now);
	return true;
}

/** What the checks of the older messages found: nothing, a limit, or a call that did not answer. */
type Older = { kind: "clear" } | { kind: "forbidden" } | Extract<DecisionResult, { ok: false }>;

/** One question per block. The first limit or failure ends it. */
async function checkOlder(
	deps: ReviewDeps,
	ask: { token: string; modelId: string; fields: AskFields },
	blocks: string[]
): Promise<Older> {
	const queue = [...blocks];
	let found: Older = { kind: "clear" };
	const worker = async () => {
		for (let block = queue.shift(); block !== undefined; block = queue.shift()) {
			const r = await deps.callOlder({ ...ask, block });
			const got: Older | undefined = !r.ok
				? r
				: r.probability >= OLDER_FORBIDS
					? { kind: "forbidden" }
					: undefined;
			if (got && found.kind === "clear") found = got;
			if (found.kind !== "clear") return;
		}
	};
	await Promise.all(Array.from({ length: OLDER_PARALLEL }, worker));
	return found;
}

async function judge(ctx: Ctx): Promise<Verdict> {
	const { request, settings, deps, deviceId } = ctx;
	const t = targetsOf(request);

	const rule = staticEscalateReason({ tool: ruleTool(request), targets: t.all });
	if (rule) return esc(ruleNote(rule));

	let workspace = "";
	try {
		const list = await ctx.link.workspaceList();
		workspace = list.workspaces.find((w) => w.id === ctx.session.workspaceId)?.path ?? "";
	} catch {
		/* the model decides on the ask alone; the workspace is context, not a requirement */
	}
	const scope = str(request.metadata?.["scope"]);
	const cwd = workingDir(request);
	const fields: AskFields = {
		class: ctx.cls,
		...(scope ? { scope } : {}),
		tool: request.tool,
		title: request.title ?? "",
		// A call that runs no command is read by its arguments, as a chat's is (askFields.ts).
		...(t.command || t.input ? { command: t.command || t.input } : {}),
		...(t.path ? { path: t.path } : {}),
		...(cwd ? { cwd } : {}),
		sessionTitle: ctx.session.title ?? "",
		workspace,
		...(request.secretKey
			? { secret: { key: request.secretKey, file: request.secretFile ?? "" } }
			: {}),
	};
	// Cut off, a long command could hide what matters in the part the model never saw.
	if (tooLong(fields)) return esc(ruleNote("it is too long for the approval model"));

	const now = deps.now();
	if (!underCap(deviceId, settings.maxPerHourPerMachine, now)) return esc(cappedNote());
	const owner = ctx.userId.toHexString();
	const route = routeKey(owner, settings.decisionModelId ?? "");
	// With every slot taken the ask waits a little, then is the user's to answer, never the rule's:
	// asking a lot at once must not be a way past the model. Taken before the probe below, which a
	// full house would otherwise use up.
	if (!(await takeSlot(owner, Math.min(SLOT_WAIT_MS, deps.watchdogMs() / 4)))) {
		return esc(busyNote(), "error");
	}
	const release = () => freeSlot(owner);
	if (!mayCall(route, deps.now())) {
		release();
		return { kind: "unanswered", escalate: esc(unavailableNote(), "error") };
	}

	let token: string;
	try {
		token = await deps.token(ctx.userId);
	} catch (err) {
		const why = err instanceof Error ? err.message : "no access";
		release();
		return {
			kind: "unanswered",
			escalate: {
				kind: "escalate",
				note: noAccessNote(),
				outcome: "error",
				probability: null,
				reason: `${noAccessNote()} (${why})`.slice(0, 500),
			},
		};
	}

	countReview(deviceId, now);
	let result: DecisionResult;
	let older: Older = { kind: "clear" };
	// Set when the policy sent lets what the user asked for count: checked again before an allow.
	let recheck: BuildRead | undefined;
	try {
		// What the user asked and what the session did (ADR 0156), only now that the ask is going to
		// the model; a build that fails or gets nothing leaves the request as it was.
		let context: ReviewContext | undefined;
		const read: BuildRead = { sessionIds: [], records: [] };
		if (deps.context) {
			try {
				const rootSessionId = ctx.session.rootId || ctx.envelope.rootSessionId;
				context = await buildMachineContext({
					userId: ctx.userId,
					deviceId,
					sessionId: request.sessionId || ctx.envelope.sessionId,
					// A sub-agent's ask: the user's words are its root session's (ADR 0156).
					...(rootSessionId ? { rootSessionId } : {}),
					parentId: ctx.session.parentId,
					backend: ctx.session.backend,
					// What the user allowed counts only in the same workspace.
					workspaceId: ctx.session.workspaceId,
					request,
					...(t.command ? { command: t.command } : {}),
					...(isCommand(request) && !t.command ? { commandUnread: true } : {}),
					...(t.path ? { path: t.path } : {}),
					link: ctx.link,
					deps: deps.context,
					read,
				});
			} catch (err) {
				logger.warn({ err: String(err), requestId: request.id }, "review: no context");
			}
		}
		const modelId = settings.decisionModelId ?? "";
		// How large a request would be, for the narrow build.
		const size: BodySize = {
			request: (c) => bodyBytes(decisionBody(modelId, settings.instructions, fields, c)),
			block: (block) => bodyBytes(blockDecisionBody(modelId, fields, block)),
		};
		const ask = () =>
			deps.call({
				token,
				modelId,
				instructions: settings.instructions,
				fields,
				...(context ? { context } : {}),
			});
		// A model that refused the usual request for its size gets the narrow one from the start.
		const known = needsNarrow(modelId, now) ? read.narrow?.(size) : undefined;
		if (known) context = known;
		result = await ask();
		if (!result.ok && result.kind === "too-large") {
			noteNarrow(modelId, now);
			const narrow = known ? undefined : read.narrow?.(size);
			if (narrow) {
				context = narrow;
				result = await ask();
			}
		}
		const blocks = context?.olderWords ?? [];
		// A block checked is words of the user's the request counts on: newer ones are looked for too.
		if (
			context &&
			(context.requestsKnown || blocks.length || !isDefaultPolicy(settings.instructions))
		) {
			recheck = read;
		}
		if (result.ok && result.probability >= settings.threshold && blocks.length) {
			older = await checkOlder(deps, { token, modelId, fields }, blocks);
		}
	} finally {
		release();
	}
	// A check of the older messages that did not answer counts as the review's own failure.
	if (older.kind !== "clear" && older.kind !== "forbidden") result = older;
	if (!result.ok) {
		if (result.kind === "refusal") {
			noteCallOk(route);
			return esc(refusedNote(), "escalated");
		}
		// Too large is the request's fault, not the route's: not a failure, and when it was a block's,
		// the main call did answer.
		if (result.kind !== "too-large") noteCallFailed(route);
		else if (older.kind === "too-large") noteCallOk(route);
		const escalate: Escalation = {
			kind: "escalate",
			note: unavailableNote(),
			outcome: "error",
			probability: null,
			reason: `${unavailableNote()} (${result.kind}: ${result.detail})`,
		};
		// Too long to judge is not a model that did not answer. Nor is a check of the older
		// messages that failed: the model had answered, and a limit of the user's is unchecked.
		if (result.kind === "too-large" || older.kind !== "clear") return escalate;
		return { kind: "unanswered", escalate };
	}
	noteCallOk(route);
	if (older.kind === "forbidden") return esc(olderLimitNote(), "escalated", result.probability);
	if (result.probability >= settings.threshold)
		return { kind: "allowed", probability: result.probability, ...(recheck ? { recheck } : {}) };
	return esc(belowNote(result.probability, settings.threshold), "escalated", result.probability);
}

/** A late answer after the ask went to the user: logged, never applied (audit M6). */
async function lateAnswer(ctx: Ctx, probability: number | null): Promise<void> {
	await record(ctx, {
		outcome: "escalated",
		probability,
		reason: "timed out, left to you",
		applied: false,
	});
}

/**
 * The mode was read once, before the judging: the user may have left Auto since. Read again right
 * before an allow goes out; anything but Auto (or an unreadable session) is the user's to answer.
 */
async function stillAuto(ctx: Ctx): Promise<boolean> {
	try {
		const { session } = await ctx.link.sessionGet({
			sessionId: ctx.request.sessionId || ctx.envelope.sessionId,
		});
		return session.permissionMode === "ask" && !!session.autoClasses;
	} catch {
		return false;
	}
}

async function leftAuto(ctx: Ctx, probability: number | null, send: (note?: string) => void) {
	await record(ctx, {
		outcome: "escalated",
		probability,
		reason: "the session left Auto while the approval model judged: left to you",
		applied: false,
	});
	send();
}

/** How long the last look for new words of the user's may take before the ask goes to them. */
export const RECHECK_MS = 1000;

/** True only when it is known that the user wrote nothing the judged request did not have. */
async function nothingNew(ctx: Ctx, read: BuildRead): Promise<boolean> {
	const store = ctx.deps.context?.store;
	if (!store || read.chatUnknown) return false;
	const newer = await within(
		Promise.resolve().then(() =>
			store.newerUserWords(ctx.userId, { ...read, deviceId: ctx.deviceId })
		),
		RECHECK_MS
	);
	return newer === false;
}

async function allow(
	ctx: Ctx,
	p: number,
	send: (note?: string) => void,
	recheck?: BuildRead
): Promise<void> {
	const { request, settings } = ctx;
	if (ctx.handedOver()) return lateAnswer(ctx, p);
	if (!(await stillAuto(ctx)))
		return ctx.handedOver() ? lateAnswer(ctx, p) : leftAuto(ctx, p, send);
	if (ctx.handedOver()) return lateAnswer(ctx, p);
	// Last, just before the reply: a message sent while the model judged may take a request back.
	if (recheck && !(await nothingNew(ctx, recheck))) {
		if (ctx.handedOver()) return lateAnswer(ctx, p);
		setReviewNote(request.id, { text: newWordsNote(), allowed: false });
		await record(ctx, {
			outcome: "escalated",
			probability: p,
			reason: newWordsNote(),
			applied: false,
		});
		return send(newWordsNote());
	}
	if (ctx.handedOver()) return lateAnswer(ctx, p);
	const model = settings.decisionModelId ?? "";
	// The note is in place before the machine's `permission.replied` reaches the card.
	setReviewNote(request.id, { text: allowedNote(), allowed: true });
	let applied = false;
	let reason = `p=${p.toFixed(2)}`;
	try {
		const actor = { kind: "review-model" as const, modelId: model, reason: `p=${p.toFixed(2)}` };
		const res = await ctx.link.permissionReply({
			sessionId: request.sessionId || ctx.envelope.sessionId,
			requestId: request.id,
			decision: "once",
			actor,
		});
		applied = res.alreadyResolved !== true;
		if (!applied) {
			reason += " (the ask was already answered: not applied)";
			clearReviewNote(request.id);
		}
	} catch (err) {
		clearReviewNote(request.id);
		reason += ` (could not be delivered: ${err instanceof Error ? err.message : "error"})`;
		await record(ctx, { outcome: "error", probability: p, reason, applied: false });
		// The allow never reached the machine: the user has to know.
		// Refused by the machine, not lost on the way: the model was reached.
		const note =
			err instanceof OpError && err.code === "invalid" ? machineRefusedNote() : unavailableNote();
		setReviewNote(request.id, { text: note, allowed: false });
		return send(note);
	}
	await record(ctx, { outcome: "allowed", probability: p, reason, applied });
}

/**
 * An outside ask the secret rules would have run, allowed once because there is no model to ask.
 * When the model was asked and did not answer, `instead` is what the card gets if the allow cannot
 * be sent.
 */
async function allowByRule(
	ctx: Ctx,
	why: "no approval model" | "the approval model did not answer",
	send: (note?: string) => void,
	instead?: Escalation
): Promise<void> {
	const { request } = ctx;
	if (ctx.handedOver()) return lateAnswer(ctx, null);
	if (!(await stillAuto(ctx)))
		return ctx.handedOver() ? lateAnswer(ctx, null) : leftAuto(ctx, null, send);
	if (ctx.handedOver()) return lateAnswer(ctx, null);
	const reason = `ran by the secret rules: ${why}`;
	setReviewNote(request.id, { text: secretRulesNote(why), allowed: true });
	let applied = false;
	try {
		const res = await ctx.link.permissionReply({
			sessionId: request.sessionId || ctx.envelope.sessionId,
			requestId: request.id,
			decision: "once",
			actor: { kind: "rule", reason },
		});
		applied = res.alreadyResolved !== true;
		if (!applied) clearReviewNote(request.id);
	} catch (err) {
		clearReviewNote(request.id);
		await record(ctx, {
			outcome: "error",
			probability: null,
			reason: `${reason} (could not be delivered: ${err instanceof Error ? err.message : "error"})`,
			applied: false,
		});
		if (instead) setReviewNote(request.id, { text: instead.note, allowed: false });
		return send(instead?.note);
	}
	await record(ctx, { outcome: "allowed", probability: null, reason, applied });
}

/** A plain read (ADR 0107 amendment): allowed once by rule. No model call, no rate-cap use. */
async function allowReadOnly(ctx: Ctx, send: (note?: string) => void): Promise<void> {
	const { request } = ctx;
	if (ctx.handedOver()) return lateAnswer(ctx, null);
	if (!(await stillAuto(ctx)))
		return ctx.handedOver() ? lateAnswer(ctx, null) : leftAuto(ctx, null, send);
	if (ctx.handedOver()) return lateAnswer(ctx, null);
	const reason =
		request.readOnly === true
			? "a plain read inside the workspace"
			: "a listing of names outside the workspace";
	setReviewNote(request.id, { text: readOnlyNote(), allowed: true });
	let applied = false;
	try {
		const res = await ctx.link.permissionReply({
			sessionId: request.sessionId || ctx.envelope.sessionId,
			requestId: request.id,
			decision: "once",
			actor: { kind: "rule", reason },
		});
		applied = res.alreadyResolved !== true;
		if (!applied) clearReviewNote(request.id);
	} catch (err) {
		clearReviewNote(request.id);
		await record(ctx, {
			outcome: "error",
			probability: null,
			reason: `${reason} (could not be delivered: ${err instanceof Error ? err.message : "error"})`,
			applied: false,
		});
		// Not delivered: the ask is still a card, as it was before the rule.
		return send();
	}
	await record(ctx, { outcome: "read-only", probability: null, reason, applied });
}

async function record(
	ctx: Ctx,
	row: { outcome: ReviewOutcome; probability: number | null; reason: string; applied: boolean }
): Promise<void> {
	const { request, deps } = ctx;
	const t = targetsOf(request);
	try {
		await deps.log({
			userId: ctx.userId,
			deviceId: ctx.deviceId,
			machine: await deps.deviceName(ctx.userId, ctx.deviceId),
			sessionId: request.sessionId || ctx.envelope.sessionId,
			class: ctx.cls,
			summary: t.command ?? t.path ?? request.title ?? request.tool,
			probability: row.probability,
			outcome: row.outcome,
			reason: row.reason,
			applied: row.applied,
			modelId: ctx.settings.decisionModelId ?? "",
		});
	} catch (err) {
		// The audit is best-effort, like the rest of the store: never let it change the decision.
		logger.warn({ err: String(err) }, "review: could not write the log");
	}
}
