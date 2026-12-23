/**
 * `/api/v3/agents/approvals` and `/rules`: an agent's asks in the shape chats' approvals have,
 * worded by what the agent cards use (`codeInboxCards.ts`, `approvalSummary.ts`, `approvalText.ts`,
 * `withReviewNote`), and the answering of one. What is done on the computer is the code panel's
 * shared code (`server/code/panel/approvals.ts`), which alone mints relay tickets.
 *
 * Every wire field of a pending ask is used here or left out by name, so that a new one fails
 * `npm run check`.
 */
import { createHash } from "node:crypto";
import type { AgentApprovalItem, agentRulesSchema } from "#lib/api/v3/agentApprovals.ts";
import { m } from "#lib/paraglide/messages.js";
import {
	pendingAsks,
	replyPermission,
	replyQuestion,
	type AskContext,
} from "#lib/server/code/panel/approvals.ts";
import { resolveReplyTarget } from "#lib/server/code/panel/lookup.ts";
import { panelRefusal } from "#lib/server/code/panel/refusal.ts";
import { findTicket } from "#lib/server/code/relay/tickets.ts";
import { serializedFor } from "#lib/server/code/relay/limits.ts";
import { isAskHeld } from "#lib/server/review/wording.ts";
import { agentFactsOf, askedByLabel, relayFactsOf, relayTitleOf } from "#lib/utils/approvalText.ts";
import { CONFIRM_ALWAYS_TAGS, RISK_LABELS, summarizeApproval } from "#lib/utils/approvalSummary.ts";
import { permissionToElicitation, questionToElicitation } from "#lib/utils/codeInboxCards.ts";
import { MAX_OTHER_CHARS } from "#lib/types/McpElicitation.ts";
import type { RelayCardView } from "#lib/types/CodeRelay.ts";
import type {
	PendingPermission,
	PendingQuestion,
	PermissionRequest,
	PermissionRulesResult,
	Question,
} from "#lib/types/machineProtocol.ts";
import type { z } from "zod";
import { argumentsText, questionWords } from "./approvals.ts";
import { ApiProblem } from "./problem.ts";

type AssertNever<T extends never> = T;
export type PendingIsMapped = AssertNever<
	Exclude<
		keyof PendingPermission | keyof PendingQuestion,
		// `agentId`, `rootAgentId`, `agentTitle`.
		"sessionId" | "rootId" | "sessionTitle" | "workspaceId" | "request"
	>
>;
export type PermissionIsMapped = AssertNever<
	Exclude<
		keyof PendingPermission["request"],
		| "id"
		| "tool"
		| "metadata"
		| "class"
		| "readOnly"
		| "secretKey"
		| "secretFile"
		| "reviewNote"
		| "patterns"
		| "always"
		// Left out: the ask's own session is the pending row's; the title is not on the card; the
		// call and message ids are the transcript's; `reviewing` asks are not listed.
		| "sessionId"
		| "title"
		| "callId"
		| "messageId"
		| "reviewing"
	>
>;
export type QuestionIsMapped = AssertNever<
	Exclude<keyof PendingQuestion["request"], "id" | "questions" | "callId">
>;

const askedByOf = (row: { sessionId: string; rootId?: string; sessionTitle: string }) =>
	askedByLabel({
		elicitationId: "",
		message: "",
		...(row.rootId && row.rootId !== row.sessionId
			? { childSessionId: row.sessionId, childTitle: row.sessionTitle }
			: {}),
	} as Parameters<typeof askedByLabel>[0]) ?? undefined;

function base(row: PendingPermission | PendingQuestion, computerId: string) {
	return {
		computerId,
		agentId: row.sessionId,
		rootAgentId: row.rootId || row.sessionId,
		workspaceId: row.workspaceId,
		agentTitle: row.sessionTitle || row.sessionId,
		askedBy: askedByOf(row),
		notes: [] as string[],
		facts: [] as { label: string; value: string }[],
		risks: [] as { id: string; label: string }[],
		fields: [] as AgentApprovalItem["fields"],
	};
}

const texts = (value: unknown): string[] =>
	Array.isArray(value)
		? value.flatMap((v) => (typeof v === "string" && v ? [v] : []))
		: typeof value === "string" && value
			? [value]
			: [];

/** The files an ask's metadata names, as galopin reads them (`metaPaths`). */
function filesNamed(metadata: Record<string, unknown>): string[] {
	const files = Array.isArray(metadata.files) ? metadata.files : [];
	const named = files.flatMap((file) => {
		if (typeof file === "string") return texts(file);
		const entry = (file ?? {}) as { filePath?: unknown; relativePath?: unknown };
		return texts(entry.filePath || entry.relativePath);
	});
	return named.length ? named : texts(metadata.filepath);
}

/**
 * The most an "always" may let through: everything galopin could scope one to, so that an app
 * never shows less than what is stored (`alwaysPatterns` in galopin picks from these).
 */
export function alwaysCovers(request: PendingPermission["request"]): string[] {
	const metadata = request.metadata ?? {};
	const acp = (metadata.acp ?? {}) as { command?: unknown; paths?: unknown };
	const tool = request.tool.toLowerCase();
	const command = request.class === "command" || tool === "bash" || texts(acp.command).length > 0;
	const files = request.class === "edit" || tool === "edit" || tool === "read";
	const outside = request.class === "outside" || tool === "external_directory";
	const named = [...filesNamed(metadata), ...texts(acp.paths)];
	const found = [
		...request.patterns,
		...texts(acp.command),
		...(command ? [] : named),
		// A command or a file is stored exactly, never the wider pattern the engine proposes.
		...(command || files ? [] : request.always),
	];
	if (outside && !request.patterns.length && !request.always.length) {
		found.push(...named.map((path) => `${path.replace(/\/[^/]*$/, "")}/*`));
	}
	const covers = [...new Set(found.filter(Boolean))];
	if (covers.length || command || files) return covers;
	return ["*"];
}

/** The relay card's view, when this is a call to another computer (`withReviewNote` put it there). */
const relayOf = (request: PendingPermission["request"]) => {
	const relay = request.metadata?.relay;
	return relay && typeof relay === "object" ? (relay as RelayCardView) : undefined;
};

/**
 * What an accept is bound to: a hash of the ask's own content, keys in a fixed order. An id says
 * which ask, not what it asks: an engine may use one again for something else.
 */
const digest = (content: unknown) =>
	createHash("sha256")
		.update(
			JSON.stringify(content, (_key, value) =>
				value && typeof value === "object" && !Array.isArray(value)
					? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
					: value
			)
		)
		.digest("base64url");

/** Everything of a tool ask that the user decides on: what it does and what the item says of it. */
const permissionDigest = (request: PendingPermission["request"]) => {
	// `reviewNote` is Cerea's own addition (`withReviewNote`), not a field the computer sends.
	const {
		tool,
		class: kind,
		metadata,
		patterns,
		always,
		reviewNote,
	} = request as PermissionRequest;
	return digest({
		tool,
		class: kind,
		metadata,
		patterns,
		always,
		reviewNote,
		readOnly: request.readOnly === true,
		// A computer may send one that is not there as null or leave it out.
		secretKey: request.secretKey ?? undefined,
		secretFile: request.secretFile ?? undefined,
	});
};

/**
 * The asks as this interface shows and answers them. A relayed ask can be allowed only while
 * Cerea holds the unanswered ticket its card carries: without it (expired, or revoked because a
 * reply got no answer) it is shown as one that cannot be approved.
 */
export async function shownAsks(link: AskContext["link"], deviceId: string) {
	const pending = await pendingAsks(link, deviceId);
	const permissions = await Promise.all(
		pending.permissions.map(async (row) => {
			const relay = relayOf(row.request);
			if (!relay?.approvable) return row;
			const held = await findTicket(deviceId, row.request.id);
			const live =
				held?.state === "asked" &&
				held.hash === relay.ticket &&
				held.callerSessionId === row.sessionId &&
				held.expiresAt.getTime() > Date.now();
			if (live) return row;
			const metadata = { relay: { approvable: false } };
			return { ...row, request: { ...row.request, metadata } };
		})
	);
	return { ...pending, permissions };
}

/** One tool ask as its card words it and offers it. Call inside the user's locale. */
export function permissionItem(row: PendingPermission, computerId: string): AgentApprovalItem {
	const request = row.request;
	const card = permissionToElicitation(request);
	const tool = request.tool;
	const args = card.toolApproval?.args ?? {};
	const galopin = args.galopin === true;
	const relay = relayOf(request);
	const item = base(row, computerId);
	if (relay) item.notes.push(m["chat.approval.relay.badge"]());
	if (card.secretValue) {
		item.notes.push(
			m["chat.approval.secret_value"]({
				key: card.secretValue.key,
				file: card.secretValue.file,
			})
		);
	}
	if (card.reviewNote) item.notes.push(card.reviewNote);

	let title: string;
	let exact: string | undefined;
	if (relay?.approvable) {
		title = relayTitleOf(relay.op);
		item.facts = relayFactsOf(relay).map(({ label, value }) => ({ label, value }));
		if (relay.op === "spawn") item.notes.push(m["chat.approval.relay.starts_on_ask"]());
		item.notes.push(m["chat.approval.relay.no_always"]());
	} else if (relay) {
		title = m["chat.approval.relay.unapprovable_title"]();
		item.notes.push(m["chat.approval.relay.unapprovable"]());
		if (relay.reason) item.notes.push(relay.reason);
	} else if (galopin) {
		title = m["chat.approval.agent_action"]();
		item.facts = agentFactsOf(tool, args).map(({ label, value }) => ({ label, value }));
		if (!item.facts.length) exact = argumentsText(args);
	} else {
		const summary = summarizeApproval({
			tool,
			args,
			class: request.class ?? null,
			readOnly: request.readOnly ?? null,
		});
		title = summary.title;
		item.risks = summary.tags.map((id) => ({ id, label: RISK_LABELS[id]() }));
		// What the card shows behind "Show details": a command as it is, else the arguments.
		exact = summary.detail && tool.toLowerCase() === "bash" ? summary.detail : argumentsText(args);
	}

	const offersAlways = !galopin && !relay && tool !== "doom_loop";
	const covers = offersAlways ? alwaysCovers(request) : undefined;
	const ticket = relay?.approvable ? relay.ticket : undefined;
	const shown = permissionDigest(request);
	const confirm = item.risks.some((risk) => CONFIRM_ALWAYS_TAGS.has(risk.id as never));
	const always = covers && {
		label: tool === "edit" ? m["chat.approval.always_edits"]() : m["chat.approval.always"](),
		action: "accept" as const,
		content: { scope: "always", shown },
		help: [
			...(confirm ? [m["chat.approval.always_confirm"]()] : []),
			m["chat.approval.always_covers"]({
				list:
					covers.join(", ") === "*"
						? m["chat.approval.always_covers_tool"]({ tool })
						: covers.join(", "),
			}),
		].join(" "),
	};
	return {
		...item,
		id: request.id,
		kind: "tool",
		title,
		tool,
		argumentsText: exact,
		alwaysCovers: covers,
		actions: [
			{
				label: relay ? m["chat.approval.relay.reject"]() : m["chat.approval.deny"](),
				action: "decline",
			},
			...(always ? [always] : []),
			...(!relay || relay.approvable
				? [
						{
							label: m["chat.approval.allow_once"](),
							action: "accept" as const,
							content: { scope: "once", shown, ...(ticket ? { ticket } : {}) },
						},
					]
				: []),
		],
	};
}

export function questionItem(row: PendingQuestion, computerId: string): AgentApprovalItem {
	const card = questionToElicitation(row.request.id, row.request.questions);
	const words = questionWords(card);
	const shown = digest(row.request.questions);
	return {
		...base(row, computerId),
		id: row.request.id,
		...words,
		actions: words.actions.map((offered) =>
			offered.action === "accept" ? { ...offered, content: { shown } } : offered
		),
	};
}

const keyOf = (item: { agentId: string; id: string }) => `${item.agentId} ${item.id}`;
export { keyOf as askKey };

// -- answering ----------------------------------------------------------------------------------

export interface Answer {
	agentId: string;
	id: string;
	action: "accept" | "decline";
	content?: Record<string, string | number | boolean | string[]>;
}

const notListed = () =>
	new ApiProblem("invalid_request", "Send one of the actions listed for this ask.", {
		fields: ["body.content"],
	});
const changed = () =>
	new ApiProblem(
		"approval_changed",
		"This request changed after it was shown. Read the list again."
	);
const answered = () =>
	new ApiProblem("already_answered", "This is not waiting any more: it was answered or withdrawn.");

/** The decision of one of the listed actions, or a refusal. */
function decisionOf(item: AgentApprovalItem, { action, content = {} }: Answer) {
	const { scope, ticket, shown, ...rest } = content;
	// An accept that does not say what was shown cannot be matched to the ask as it is now.
	if (action === "accept" && shown === undefined) throw changed();
	if (Object.keys(rest).length) throw notListed();
	const listed = item.actions.find(
		(offered) => offered.action === action && offered.content?.scope === scope
	);
	if (!listed) {
		// With what is shown now, a scope that is not offered was never offered: the request is
		// wrong. Without it, the card the user saw is not the one that waits.
		const current = item.actions.some(
			(offered) => offered.action === "accept" && offered.content?.shown === shown
		);
		throw action === "accept" && !current ? changed() : notListed();
	}
	if (listed.content?.ticket !== ticket || listed.content?.shown !== shown) throw changed();
	return {
		decision:
			action === "decline"
				? ("reject" as const)
				: scope === "always"
					? ("always" as const)
					: ("once" as const),
		ticket: typeof ticket === "string" ? ticket : undefined,
	};
}

/** The fields of a question's answer, in the questions' order. */
function answersOf(questions: Question[], content: Answer["content"] = {}): string[][] {
	const names = questions.map((_, i) => `q${i}`);
	const wrong = (name: string, why: string) =>
		new ApiProblem("invalid_request", why, { fields: [`body.content.${name}`] });
	const extra = Object.keys(content).find((name) => !names.includes(name));
	if (extra !== undefined) throw wrong(extra, "There is no such field.");
	return questions.map((question, i) => {
		const value = content[`q${i}`];
		const values = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
		if (!values.length || values.some((v) => !v.trim())) {
			throw wrong(`q${i}`, "Answer every question.");
		}
		if (values.length > 1 && !question.multiple) throw wrong(`q${i}`, "Choose one answer.");
		const labels = question.options.map((option) => option.label);
		for (const chosen of values) {
			if (labels.includes(chosen)) continue;
			if (question.custom === false) throw wrong(`q${i}`, "Choose one of the options.");
			if (chosen.length > MAX_OTHER_CHARS) throw wrong(`q${i}`, "This answer is too long.");
		}
		return values;
	});
}

/** A reply that got no answer may or may not have arrived: say how to find out. */
async function forwarded<T>(send: () => Promise<T>): Promise<T> {
	try {
		return await send();
	} catch (err) {
		if (panelRefusal(err)?.code !== "computer_did_not_answer") throw err;
		throw new ApiProblem(
			"computer_did_not_answer",
			"The computer did not answer, so it is not known whether your answer arrived. Read the approvals again: if this one is still listed, answer it with the actions it lists now."
		);
	}
}

/**
 * Answer one ask. It is read from the computer first: only what is listed now, with one of the
 * actions listed, is forwarded. Answers to one ask run one at a time, so that of two at once only
 * one reaches the computer.
 */
export function answerAsk(ctx: AskContext, answer: Answer): Promise<void> {
	return serializedFor(`v3-answer:${ctx.deviceId}:${answer.agentId}:${answer.id}`, async () => {
		const read = async () => {
			const pending = await shownAsks(ctx.link, ctx.deviceId);
			const mine = (row: PendingPermission | PendingQuestion) =>
				row.sessionId === answer.agentId && row.request.id === answer.id;
			return {
				pending,
				permission: pending.permissions.find(mine),
				question: pending.questions.find(mine),
			};
		};
		let asks = await read();
		const row = asks.permission ?? asks.question;
		if (row?.rootId && row.rootId !== row.sessionId) {
			// Looking a sub-agent up is a call to the computer: read the ask again after it, so that
			// what is compared is what is there when the answer is forwarded.
			await resolveReplyTarget(ctx.link, row.rootId, row.sessionId);
			asks = await read();
		}
		const { pending, permission, question } = asks;
		if (permission) {
			const item = permissionItem(permission, ctx.deviceId);
			const { decision, ticket } = decisionOf(item, answer);
			const reply = await forwarded(() =>
				replyPermission(ctx, {
					sessionId: permission.sessionId,
					requestId: answer.id,
					decision,
					ticket,
				})
			);
			if (reply.alreadyResolved) throw answered();
			return;
		}
		if (question) {
			let answers: string[][] | undefined;
			if (answer.action === "decline") {
				if (Object.keys(answer.content ?? {}).length) throw notListed();
			} else {
				const { shown, ...fields } = answer.content ?? {};
				if (shown !== digest(question.request.questions)) throw changed();
				answers = answersOf(question.request.questions, fields);
			}
			await forwarded(() =>
				replyQuestion(ctx.link, {
					sessionId: question.sessionId,
					requestId: answer.id,
					decision: answer.action,
					answers,
				})
			);
			return;
		}
		const elsewhere = [...pending.permissions, ...pending.questions].some(
			(row) => row.request.id === answer.id
		);
		if (elsewhere || isAskHeld(answer.id)) {
			throw new ApiProblem("not_found", "Nothing like this waits for your answer.");
		}
		throw answered();
	});
}

// -- rules --------------------------------------------------------------------------------------

export function toRules(rules: PermissionRulesResult): z.input<typeof agentRulesSchema> {
	const { mode, savedApprovals, ...rest } = rules;
	return {
		...rest,
		permissions: mode,
		exceptions: savedApprovals.map(({ sessionId, ...saved }) => ({
			...saved,
			agentId: sessionId,
		})),
	};
}

export type RulesAreMapped = AssertNever<
	Exclude<
		keyof PermissionRulesResult,
		// `permissions`, `exceptions`.
		keyof z.input<typeof agentRulesSchema> | "mode" | "savedApprovals"
	>
>;
