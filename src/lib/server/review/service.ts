/**
 * The review service (ADR 0107 sections 2 and 3, ADR 0105 section 2): a machine's permission ask on
 * a session on Auto (the word `allow` plus the per-class map) is judged by a decision model instead
 * of waking the user, when the owner's own rows and the reviewer's availability say so. The
 * settings are the machine owner's (ADR 0109), never another user's. The reviewer only ever allows once or escalates; every other outcome is "comes to
 * you", with the reason on the push, the card and the log.
 *
 * The "needs you" push is interposed: it is held until the decision lands, and a watchdog pushes
 * anyway when nothing lands in time (a held push plus a crashed service would be a silent ask).
 *
 * The credential is the machine owner's own background grant, the one scheduled chat runs use
 * (`schedules/grants.ts`): asks arrive on the machine link with no browser token, and a deployment
 * key would make every user's reviews one account. No grant, or a refresh that fails, escalates.
 */
import { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { collections } from "#lib/server/database.ts";
import {
	answererFor,
	appendReviewLog,
	autoPermissionsEnabled,
	deviceOptedOut,
	effectiveReviewSettings,
} from "#lib/server/agentReview.ts";
import { deviceBackends, MachineLink } from "#lib/server/code/machines.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";
import { accessTokenFor } from "#lib/server/schedules/grants.ts";
import type { ReviewContext } from "#lib/types/ChatToolReview.ts";
import type { AgentReviewSettings, ReviewAnswerer, ReviewOutcome } from "#lib/types/AgentReview.ts";
import type { Envelope, PermissionClass, PermissionRequest } from "#lib/types/machineProtocol.ts";
import { _resetHealth, mayCall, noteCallFailed, noteCallOk } from "./health";
import { askDecisionModel, type DecisionResult } from "./call";
import { tooLong, type AskFields } from "./frame";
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
	noAccessNote,
	releaseAsk,
	refusedNote,
	ruleNote,
	setReviewNote,
	unavailableNote,
} from "./wording";
import { appConfig } from "#lib/server/appConfig.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

/** What the service needs from the outside; the defaults are the real ones, specs pass fakes. */
export interface ReviewDeps {
	/** The machine owner's settings (ADR 0109), on only while the deployment's switch is on too. */
	settings: (userId: ObjectId) => Promise<AgentReviewSettings>;
	killSwitchOn: () => boolean;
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
	optedOut: deviceOptedOut,
	token: async (userId) => {
		if (!isGatewayPreset()) throw new NoAccess("this deployment has no gateway sign-in");
		// `forSchedule`: the person's switch that stops background use of their access also stops this.
		return (await accessTokenFor(userId, { forSchedule: true })).value;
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
let activeCalls = 0;
const lastCapPush = new Map<string, number>();
const CAP_PUSH_EVERY_MS = 60_000;

export function _resetReviewState(): void {
	perMachine.clear();
	inflight.clear();
	lastCapPush.clear();
	activeCalls = 0;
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

// -- the ask's own fields ---------------------------------------------------------------------

function str(v: unknown): string | undefined {
	return typeof v === "string" && v ? v : undefined;
}

/** The command or path of one ask, from its patterns and metadata. An ACP engine's ask carries its
 * command in `metadata.acp`, and no patterns. */
export function targetsOf(request: PermissionRequest): {
	command?: string;
	path?: string;
	all: string[];
} {
	const md = request.metadata ?? {};
	const acp = md["acp"] as { command?: unknown } | undefined;
	const mdCommand = str(md["command"]) ?? str(acp?.command);
	const mdPath = str(md["filepath"]) ?? str(md["filePath"]) ?? str(md["path"]) ?? str(md["file"]);
	const patterns = (request.patterns ?? []).filter((p) => typeof p === "string");
	const all = [...patterns, ...(mdCommand ? [mdCommand] : []), ...(mdPath ? [mdPath] : [])];
	if (request.tool === "bash") return { command: mdCommand ?? patterns.join("\n"), all };
	return { path: mdPath ?? patterns.join(", "), all, ...(mdCommand ? { command: mdCommand } : {}) };
}

// -- the rows ---------------------------------------------------------------------------------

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

function isCommand(request: PermissionRequest): boolean {
	const acp = request.metadata?.["acp"] as { command?: unknown } | undefined;
	return request.tool === "bash" || request.tool === "execute" || !!str(acp?.command);
}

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
 * Who answers an ask: its class's row. A secrets one (the machine labelled it so or found a secret
 * in it, `secretKey`, or it names a `.env` file or a credential store) is also the secrets row's,
 * and a command is the commands row's too: "you" on any row it belongs to is the user's.
 */
function answererOfAsk(
	settings: AgentReviewSettings,
	cls: PermissionClass,
	request: PermissionRequest,
	targets: string[],
	secrets: boolean
): ReviewAnswerer {
	const own = answererFor(settings, cls);
	if (!secrets) return own;
	const classes: PermissionClass[] = [cls, "secrets"];
	if (cls === "secrets") classes.push(...underlyingClasses(request, targets));
	if (isCommand(request)) classes.push("command");
	if (classes.some((c) => answererFor(settings, c) === "you")) return "you";
	// Secret rules raises a card only for what is the user's to answer. It reads files freely, so
	// as an underlying row (above) it decides nothing by itself.
	return own === "rules" ? "rules" : "reviewer";
}

// -- the decision -----------------------------------------------------------------------------

type Verdict =
	| { kind: "pass" }
	| { kind: "allowed"; probability: number; recheck?: BuildRead }
	| {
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
): Verdict {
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
	const request = event.request;
	// A relayed ask (ADR 0121) is never the reviewer's: its content is peer-influenced text and
	// the reviewer is a model. It goes to the user, whatever the session's Auto map says.
	if (request.metadata && Object.hasOwn(request.metadata, "relay")) return push(undefined);
	const key = `${deviceId}:${request.id}`;
	if (inflight.has(key)) return;
	inflight.add(key);

	let pushed = false;
	const send = (note?: string) => {
		if (pushed) return;
		pushed = true;
		// The decision is the user's from here: the card is shown, and nothing the reviewer
		// answers later may allow it (`allow` and `allowReadOnly` check `handedOver`).
		releaseAsk(request.id);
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
		const targets = targetsOf(request).all;
		const secrets = cls === "secrets" || !!request.secretKey || namesSecretFile(targets);
		const answerer = cls ? answererOfAsk(settings, cls, request, targets, secrets) : undefined;
		// A plain read the MACHINE marked (never agent metadata): answered by rule, no model. The
		// static escalate list still wins, and a secrets ask is never a plain read: it takes the
		// normal route. A device's opt-out is about the model, so it does not apply.
		const fast =
			request.readOnly === true &&
			cls === "command" &&
			answerer === "reviewer" &&
			!secrets &&
			!staticEscalateReason({ tool: request.tool, targets });
		// Not ours to judge: today's behaviour, the push goes out now.
		if (
			!deps.killSwitchOn() ||
			!settings.enabled ||
			!cls ||
			(!fast &&
				(!settings.decisionModelId ||
					answerer !== "reviewer" ||
					(await deps.optedOut(userId, deviceId))))
		) {
			return send();
		}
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
		const verdict = await judge(ctx);
		if (verdict.kind === "pass") return send();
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
		releaseAsk(request.id);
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

function capPushDue(deviceId: string, now: number): boolean {
	const last = lastCapPush.get(deviceId) ?? 0;
	if (now - last < CAP_PUSH_EVERY_MS) return false;
	lastCapPush.set(deviceId, now);
	return true;
}

async function judge(ctx: Ctx): Promise<Verdict> {
	const { request, settings, deps, deviceId } = ctx;
	const t = targetsOf(request);

	// With outside access on Secret rules, a secret leaving the computer is what that row asks the
	// user about. An older galopin names no `secretKey` for a credential store on an
	// outbound line, and marks it only as a `secrets` command.
	if (settings.perClass.outside === "rules") {
		if (request.secretKey) return esc(ruleNote("it could send a secret off this computer"));
		if (ctx.cls === "secrets" && isCommand(request))
			return esc(
				ruleNote(
					"it touches a secret, or the computer could not check it, with outside access on Secret rules"
				)
			);
	}
	const rule = staticEscalateReason({ tool: request.tool, targets: t.all });
	if (rule) return esc(ruleNote(rule));

	let workspace = "";
	try {
		const list = await ctx.link.workspaceList();
		workspace = list.workspaces.find((w) => w.id === ctx.session.workspaceId)?.path ?? "";
	} catch {
		/* the model decides on the ask alone; the workspace is context, not a requirement */
	}
	const scope = str(request.metadata?.["scope"]);
	const fields: AskFields = {
		class: ctx.cls,
		...(scope ? { scope } : {}),
		tool: request.tool,
		title: request.title ?? "",
		...(t.command ? { command: t.command } : {}),
		...(t.path ? { path: t.path } : {}),
		sessionTitle: ctx.session.title ?? "",
		workspace,
		...(request.secretKey
			? { secret: { key: request.secretKey, file: request.secretFile ?? "" } }
			: {}),
	};
	// Cut off, a long command could hide what matters in the part the model never saw.
	if (tooLong(fields)) return esc(ruleNote("it is too long to review"));

	const now = deps.now();
	if (!underCap(deviceId, settings.maxPerHourPerMachine, now)) return esc(cappedNote());
	if (!mayCall(now)) return esc(unavailableNote(), "error");
	if (activeCalls >= MAX_PARALLEL) return esc(unavailableNote(), "error");

	let token: string;
	try {
		token = await deps.token(ctx.userId);
	} catch (err) {
		const why = err instanceof Error ? err.message : "no access";
		return {
			kind: "escalate",
			note: noAccessNote(),
			outcome: "error",
			probability: null,
			reason: `${noAccessNote()} (${why})`.slice(0, 500),
		};
	}

	countReview(deviceId, now);
	activeCalls += 1;
	let result: DecisionResult;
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
		if (context && (context.requestsKnown || !isDefaultPolicy(settings.instructions))) {
			recheck = read;
		}
		result = await deps.call({
			token,
			modelId: settings.decisionModelId ?? "",
			instructions: settings.instructions,
			fields,
			...(context ? { context } : {}),
		});
	} finally {
		activeCalls -= 1;
	}
	if (!result.ok) {
		if (result.kind === "refusal") {
			noteCallOk();
			return esc(refusedNote(), "escalated");
		}
		noteCallFailed();
		return {
			kind: "escalate",
			note: unavailableNote(),
			outcome: "error",
			probability: null,
			reason: `${unavailableNote()} (${result.kind}: ${result.detail})`,
		};
	}
	noteCallOk();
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
		reason: "the session left Auto while the reviewer judged: left to you",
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
		const res = await ctx.link.permissionReply({
			sessionId: request.sessionId || ctx.envelope.sessionId,
			requestId: request.id,
			decision: "once",
			actor: { kind: "review-model", modelId: model, reason: `p=${p.toFixed(2)}` },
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
		setReviewNote(request.id, { text: unavailableNote(), allowed: false });
		return send(unavailableNote());
	}
	await record(ctx, { outcome: "allowed", probability: p, reason, applied });
}

/** A plain read (ADR 0107 amendment): allowed once by rule. No model call, no rate-cap use. */
async function allowReadOnly(ctx: Ctx, send: (note?: string) => void): Promise<void> {
	const { request } = ctx;
	if (ctx.handedOver()) return lateAnswer(ctx, null);
	if (!(await stillAuto(ctx)))
		return ctx.handedOver() ? lateAnswer(ctx, null) : leftAuto(ctx, null, send);
	if (ctx.handedOver()) return lateAnswer(ctx, null);
	const reason = "a plain read inside the workspace";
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
