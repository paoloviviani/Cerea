/**
 * What waits for one user's answer (ADR 0169, sections 8 and 13). The rows are the ones the chat's
 * cards are drawn from, and the words are made by the same functions the cards use.
 */
import { ObjectId } from "mongodb";
import { z } from "zod";
import { m } from "#lib/paraglide/messages.js";
import { LOCALE_COOKIE } from "#lib/i18n/locale.ts";
import { resolveLocale } from "#lib/i18n/resolve.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { pseudoLocaleEnabled, savedLocaleFor } from "#lib/server/localeSettings.ts";
import { runWithLocale } from "#lib/server/requestLocale.ts";
import { submitElicitationAnswer } from "#lib/server/mcp/elicitation.ts";
import { queueApprovalResume } from "#lib/server/generation/roundJoin.ts";
import { askedByLabel, browseReasonText, scheduleFactsOf } from "#lib/utils/approvalText.ts";
import { CONFIRM_ALWAYS_TAGS, RISK_LABELS, summarizeApproval } from "#lib/utils/approvalSummary.ts";
import { urlWarningsFor } from "#lib/utils/elicitationUrl.ts";
import { isCatchAllLabel } from "#lib/utils/questionOptions.ts";
import type { ElicitationField, McpElicitation } from "#lib/types/McpElicitation.ts";
import type { RequestEvent } from "@sveltejs/kit";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { ApiProblem } from "./problem.ts";
import { ownedConversationId } from "./owned.ts";
import { isWebSession } from "./serialize/web.ts";

/** Turns that can be waiting on their user. A finished or failed one takes no answer. */
const OPEN_TURNS = ["running", "awaiting_input", "waiting"] as const;

export interface OpenAsk {
	row: McpElicitation;
	title: string;
}

/**
 * The open asks of the caller, newest first. The rows name no user (a browser approval excepted),
 * so they are found through the caller's own turns, never by reading other users' rows.
 */
export async function openAsks(locals: App.Locals): Promise<OpenAsk[]> {
	const owner = ownerCondition(locals);
	const turns = await collections.turnStates
		.find({ ...owner, status: { $in: [...OPEN_TURNS] } }, { projection: { conversationId: 1 } })
		.toArray();
	const fromTurns = turns.map((turn) => turn.conversationId);
	const browse = locals.user
		? await collections.mcpElicitations
				.find(
					{ userId: await ownerFilterValue(locals.user._id), status: "pending" },
					{ projection: { conversationId: 1 } }
				)
				.toArray()
		: [];
	const candidates = [...fromTurns, ...browse.map((row) => row.conversationId)];
	if (candidates.length === 0) return [];
	const rows = await collections.mcpElicitations
		.find({
			conversationId: { $in: candidates },
			status: "pending",
			$or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }],
		})
		.toArray();
	// The reviewer is still deciding on these: the card has no buttons yet.
	const waiting = rows.filter((row) => !row.request.reviewing);
	if (waiting.length === 0) return [];
	const ids = waiting.map((row) => row.conversationId);
	const [conversations, ended] = await Promise.all([
		collections.conversations
			.find({ _id: { $in: ids }, ...owner }, { projection: { title: 1, "messages.id": 1 } })
			.toArray(),
		collections.turnStates
			.find(
				{ conversationId: { $in: ids }, status: { $in: ["failed", "done"] } },
				{ projection: { conversationId: 1, messageId: 1 } }
			)
			.toArray(),
	]);
	const byId = new Map(
		conversations.map((c) => [
			c._id.toString(),
			{ title: c.title ?? "", messages: new Set((c.messages ?? []).map((message) => message.id)) },
		])
	);
	const over = new Set(ended.map((turn) => `${turn.conversationId}:${turn.messageId}`));
	return waiting
		.flatMap((row) => {
			const conversation = byId.get(row.conversationId.toString());
			const messageId = row.pending?.messageId;
			if (!conversation) return [];
			if (messageId && !conversation.messages.has(messageId)) return [];
			if (messageId && over.has(`${row.conversationId}:${messageId}`)) {
				return [];
			}
			return [{ row, title: conversation.title }];
		})
		.sort(
			(a, b) =>
				b.row.createdAt.getTime() - a.row.createdAt.getTime() ||
				b.row.elicitationId.localeCompare(a.row.elicitationId)
		);
}

function fieldView(field: ElicitationField) {
	if (field.kind !== "select") return { ...field };
	// The free-text choice takes the place of a catch-all the ask offered, as on the cards.
	const catchAll = field.allowOther
		? field.options.find((option) => isCatchAllLabel(option.label))
		: undefined;
	const { allowOther, ...rest } = field;
	return {
		...rest,
		options: field.options.filter((option) => option !== catchAll),
		...(allowOther ? { otherLabel: catchAll?.label ?? m["chat.ask.other"]() } : {}),
	};
}

function argumentsText(args: Record<string, unknown>): string {
	try {
		return JSON.stringify(args, null, 2);
	} catch {
		return String(args);
	}
}

type Action = {
	label: string;
	action: "accept" | "decline" | "cancel";
	content?: Record<string, string>;
	help?: string;
};

/** One ask as its card words it. Call inside the user's locale. */
export function approvalView({ row, title: conversationTitle }: OpenAsk) {
	const request = row.request;
	const base = {
		id: row.elicitationId,
		conversationId: row.conversationId.toString(),
		conversationTitle,
		messageId: row.pending?.messageId,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt ?? null,
		askedBy: askedByLabel(request) ?? undefined,
		notes: [] as string[],
		facts: [] as { label: string; value: string }[],
		risks: [] as { id: string; label: string }[],
		fields: [] as ReturnType<typeof fieldView>[],
	};
	if (request.secretValue) {
		base.notes.push(
			m["chat.approval.secret_value"]({
				key: request.secretValue.key,
				file: request.secretValue.file,
			})
		);
	}
	if (request.reviewNote) base.notes.push(request.reviewNote);

	const browse = request.browse;
	if (browse) {
		const reason = browseReasonText(browse.reason);
		base.facts.push({ label: m["chat.approval.browse.site"](), value: browse.site });
		if (browse.url) base.facts.push({ label: m["chat.approval.browse.page"](), value: browse.url });
		if (reason) base.facts.push({ label: m["chat.approval.browse.why"](), value: reason });
		const scoped = (scope: string, label: string, help?: string): Action => ({
			label,
			action: "accept",
			content: { scope },
			...(help ? { help } : {}),
		});
		const actions: Action[] = [
			{
				label: browse.challenge ? m["chat.approval.browse.stop"]() : m["chat.approval.deny"](),
				action: "decline",
			},
			...(browse.siteScope && !browse.challenge
				? [
						scoped(
							"site",
							browse.reason === "script"
								? m["chat.approval.browse.allow_scripts"]()
								: m["chat.approval.browse.allow_site"]()
						),
					]
				: []),
			...(browse.taskScope && !browse.challenge
				? [
						scoped(
							"task",
							m["chat.approval.browse.allow_task"](),
							m["chat.approval.browse.allow_task_help"]()
						),
					]
				: []),
			scoped(
				"once",
				browse.challenge ? m["chat.approval.browse.continue"]() : m["chat.approval.browse.allow"]()
			),
		];
		return {
			...base,
			kind: "browser" as const,
			title: browse.sentence,
			tool: request.toolApproval?.tool,
			argumentsText: request.toolApproval ? argumentsText(request.toolApproval.args) : undefined,
			picture: browse.screenshot,
			actions,
		};
	}

	const toolApproval = request.toolApproval;
	if (toolApproval) {
		const schedule = toolApproval.tool === "schedule";
		const summary = schedule
			? null
			: summarizeApproval({ tool: toolApproval.tool, args: toolApproval.args ?? {}, chat: true });
		if (schedule) {
			base.facts.push(
				...scheduleFactsOf(toolApproval.args).map(({ label, value }) => ({ label, value }))
			);
		}
		base.risks = (summary?.tags ?? []).map((id) => ({ id, label: RISK_LABELS[id]() }));
		const confirm = summary?.tags.some((tag) => CONFIRM_ALWAYS_TAGS.has(tag));
		const actions: Action[] = [
			{ label: m["chat.approval.deny"](), action: "decline" },
			...(schedule
				? []
				: [
						{
							label: m["chat.approval.allow_conversation"](),
							action: "accept" as const,
							content: { scope: "conversation" },
							...(confirm ? { help: m["chat.approval.always_confirm"]() } : {}),
						},
					]),
			{
				label: schedule ? m["chat.approval.schedule.create"]() : m["chat.approval.allow_once"](),
				action: "accept",
				content: { scope: "once" },
			},
		];
		return {
			...base,
			kind: "tool" as const,
			title: summary?.title ?? m["chat.approval.schedule.title"](),
			tool: toolApproval.tool,
			argumentsText: argumentsText(toolApproval.args),
			actions,
		};
	}

	base.fields = (request.fields ?? []).map(fieldView);
	if (request.source === "assistant") {
		const first = request.fields?.[0];
		return {
			...base,
			kind: "question" as const,
			title: first?.description ?? first?.title ?? request.message,
			message: request.message,
			actions: [
				{ label: m["chat.ask.skip"](), action: "decline" as const },
				{ label: m["chat.ask.send"](), action: "accept" as const },
			],
		};
	}
	const link = request.mode === "url";
	if (link && request.url) base.notes.push(...urlWarningsFor(request.url));
	return {
		...base,
		kind: link ? ("link" as const) : ("form" as const),
		title: link ? m["chat.elicitation.reply_needed"]() : m["chat.elicitation.question"](),
		server: request.server,
		message: request.message,
		url: link ? request.url : undefined,
		actions: [
			{
				label: base.fields.length ? m["chat.elicitation.send"]() : m["chat.elicitation.done"](),
				action: "accept" as const,
			},
			{ label: m["chat.elicitation.decline"](), action: "decline" as const },
			{ label: m["chat.elicitation.dismiss"](), action: "cancel" as const },
		],
	};
}

/** The language the web would show the cards in: the saved one, else the client's. */
async function inUserLocale<T>(event: RequestEvent, fn: () => T): Promise<T> {
	const locale = resolveLocale({
		saved: await savedLocaleFor(event.locals),
		// The web's choice of language may be in its cookie alone.
		cookie: isWebSession(event.locals) ? event.cookies.get(LOCALE_COOKIE) : undefined,
		acceptLanguage: event.request.headers.get("accept-language"),
		pseudo: pseudoLocaleEnabled(),
	});
	return runWithLocale(locale, event.url.origin, fn);
}

const position = z.object({ t: z.number().int(), id: z.string() });

export async function listApprovals(
	event: RequestEvent,
	query: { cursor?: string; limit: number }
) {
	const after = query.cursor ? decodeCursor("approvals", position, query.cursor) : undefined;
	const all = await openAsks(event.locals);
	const rest = after
		? all.filter(
				({ row }) =>
					row.createdAt.getTime() < after.t ||
					(row.createdAt.getTime() === after.t && row.elicitationId.localeCompare(after.id) < 0)
			)
		: all;
	const page = rest.slice(0, query.limit);
	const last = page.at(-1)?.row;
	return {
		items: await inUserLocale(event, () => page.map(approvalView)),
		nextCursor:
			rest.length > page.length && last
				? encodeCursor("approvals", position, {
						t: last.createdAt.getTime(),
						id: last.elicitationId,
					})
				: null,
	};
}

/** A browser's sign-in time, kept with its answer. An app's sign-in is read when it is needed. */
function cookieAuthTime(locals: App.Locals): { authTime?: Date } {
	return !locals.appSignIn && locals.authTime ? { authTime: locals.authTime } : {};
}

export async function answerApproval(
	event: RequestEvent,
	params: { id: string; approvalId: string },
	body: { action: "accept" | "decline" | "cancel"; content?: unknown }
): Promise<{ messageId?: string }> {
	const { locals } = event;
	const conversationId = await ownedConversationId(locals, params.id);
	const result = await inUserLocale(event, () =>
		submitElicitationAnswer({
			elicitationId: params.approvalId,
			conversationId,
			action: body.action,
			content: body.content,
			serverResume: {
				...(locals.sessionId ? { sessionId: locals.sessionId } : {}),
				...(locals.user ? { userId: locals.user._id } : {}),
				...cookieAuthTime(locals),
			},
		})
	);
	if (!result.ok) {
		if (result.reason === "answered") throw new ApiProblem("already_answered", result.error);
		if (result.reason === "closed") throw new ApiProblem("no_longer_waiting", result.error);
		throw new ApiProblem(result.status === 404 ? "not_found" : "invalid_request", result.error);
	}
	// A parked question or connector call has nothing waiting on it. The web's page asks for the
	// reply to go on; for an app the server does, as it does for a tool approval.
	if (result.resume) await resumeOnServer(locals, conversationId, params.approvalId);
	return { messageId: result.messageId };
}

async function resumeOnServer(locals: App.Locals, conversationId: ObjectId, elicitationId: string) {
	const row = await collections.mcpElicitations.findOne({ elicitationId, conversationId });
	if (!row?.pending) return;
	await queueApprovalResume({
		elicitationId,
		conversationId,
		generationId: row.generationId,
		pending: {
			messageId: row.pending.messageId,
			toolCallId: row.pending.toolCallId,
			toolUuid: row.pending.toolUuid,
			userId: locals.user?._id,
			sessionId: locals.sessionId,
			...cookieAuthTime(locals),
		},
	});
	void import("#lib/server/generation/parkedSweeper.ts").then((sweeper) =>
		sweeper.sweepParkedCalls().catch((err) => logger.error({ err }, "[approval] sweep failed"))
	);
}
