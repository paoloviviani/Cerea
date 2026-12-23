/**
 * The words of an ask that the chat's cards and `GET /api/v3/approvals` both show, so that an app
 * cannot show less than the web does before the user allows something.
 */
import { m } from "#lib/paraglide/messages.js";
import { recurrenceText } from "#lib/utils/scheduleFormat.ts";
import type { ElicitationRequestPayload } from "#lib/types/McpElicitation.ts";
import type { Recurrence } from "#lib/types/Schedule.ts";
import type { RelayCardFacts, RelayOp } from "#lib/types/CodeRelay.ts";

export interface ApprovalFact {
	label: string;
	value: string;
	long?: boolean;
}

/** One of the chat's own helpers (ADR 0147), or an agent's subagent: who is asking, when it is not the assistant. */
export function askedByLabel(request: ElicitationRequestPayload): string | null {
	const helper = request.helper;
	if (helper) {
		const title = helper.title.trim();
		return helper.kind === "research"
			? m["chat.approval.helper_research"]()
			: title
				? m["chat.approval.helper_named"]({ title })
				: m["chat.approval.helper"]();
	}
	if (!request.childSessionId) return null;
	const title = request.childTitle?.trim();
	return title ? m["chat.approval.subagent_named"]({ title }) : m["chat.approval.subagent"]();
}

const BROWSE_REASONS: Record<string, () => string> = {
	submit: m["chat.approval.browse.reason.submit"],
	verb: m["chat.approval.browse.reason.verb"],
	download: m["chat.approval.browse.reason.download"],
	"new-domain": m["chat.approval.browse.reason.new-domain"],
	"unknown-element": m["chat.approval.browse.reason.unknown-element"],
	"bad-url": m["chat.approval.browse.reason.bad-url"],
	clipboard: m["chat.approval.browse.reason.clipboard"],
	"user-tab": m["chat.approval.browse.reason.user-tab"],
	upload: m["chat.approval.browse.reason.upload"],
	script: m["chat.approval.browse.reason.script"],
	dialog: m["chat.approval.browse.reason.dialog"],
	drag: m["chat.approval.browse.reason.drag"],
};

export const browseReasonText = (reason: string | undefined): string | undefined =>
	reason ? BROWSE_REASONS[reason]?.() : undefined;

/** The assistant's `schedule` proposal, in words. */
export function scheduleFactsOf(args: Record<string, unknown>): ApprovalFact[] {
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	const recurrence = args.recurrence as Recurrence | undefined;
	const facts: ApprovalFact[] = [
		{ label: m["chat.approval.schedule.name"](), value: text(args.name) },
		{
			label: m["chat.approval.schedule.repeats"](),
			value: recurrence ? `${recurrenceText(recurrence)} (${text(args.timezone) || "UTC"})` : "",
		},
		{
			label: m["chat.approval.schedule.where"](),
			value:
				args.mode === "new"
					? m["chat.approval.schedule.where_new"]()
					: args.mode === "dedicated"
						? m["chat.approval.schedule.where_dedicated"]()
						: m["chat.approval.schedule.where_continue"](),
		},
		{
			label: m["chat.approval.schedule.permission"](),
			value:
				args.permissionMode === "allow"
					? m["chat.approval.schedule.permission_allow"]()
					: m["chat.approval.schedule.permission_ask"](),
		},
		{ label: m["chat.approval.schedule.prompt"](), value: text(args.prompt), long: true },
	];
	if (typeof args.maxOccurrences === "number") {
		facts.push({
			label: m["chat.approval.schedule.stops"](),
			value: m["chat.approval.schedule.stops_value"]({ count: args.maxOccurrences }),
		});
	}
	return facts.filter((fact) => fact.value !== "");
}

/**
 * galopin's own approvals (`session_spawn`, `session_send`, `session_read`): what the agent is about
 * to do, the whole prompt or message included, since a preview would approve text never seen.
 */
export function agentFactsOf(
	tool: string | undefined,
	args: Record<string, unknown>
): ApprovalFact[] {
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	const facts: ApprovalFact[] = [];
	if (tool === "session_spawn") {
		facts.push({ label: m["chat.approval.fact.title"](), value: text(args.title) });
		facts.push({ label: m["chat.approval.fact.mode"](), value: text(args.modeId) });
		facts.push({
			label: m["chat.approval.fact.model"](),
			value: text(args.modelId) || m["chat.approval.fact.session_model"](),
		});
		// A profile is a name and a model: the card names it, and the Model
		// line above shows the model it chose.
		if (text(args.profile))
			facts.push({ label: m["chat.approval.fact.profile"](), value: text(args.profile) });
		if (text(args.committee))
			facts.push({
				label: m["chat.approval.fact.part_of"](),
				value: m["chat.approval.fact.committee"](),
			});
		facts.push({ label: m["chat.approval.fact.prompt"](), value: text(args.prompt), long: true });
	} else if (tool === "session_read") {
		const target = args.target as { title?: unknown } | undefined;
		facts.push({ label: m["chat.approval.fact.session"](), value: text(target?.title) });
		if (typeof args.last === "number")
			facts.push({
				label: m["chat.approval.fact.reads"](),
				value: m["chat.approval.fact.reads_value"]({ count: args.last }),
			});
	} else if (tool === "session_send") {
		const target = args.target as { title?: unknown } | undefined;
		if (args.fromSubagent === true) {
			// A task subagent reporting sideways: galopin cards every send it
			// makes, because its final message is its report to its parent.
			const parent = text(args.parentTitle);
			facts.push({
				label: m["chat.approval.fact.from"](),
				value: parent
					? m["chat.approval.fact.from_parent"]({ parent })
					: m["chat.approval.fact.from_unnamed"](),
			});
		}
		facts.push({ label: m["chat.approval.fact.to"](), value: text(target?.title) });
		facts.push({ label: m["chat.approval.fact.message"](), value: text(args.text), long: true });
		if (typeof args.hop === "number")
			facts.push({
				label: m["chat.approval.fact.hop"](),
				value:
					args.hop > 3
						? m["chat.approval.fact.hop_passed"]({ hop: args.hop })
						: m["chat.approval.fact.hop_of"]({ hop: args.hop }),
			});
	}
	return facts.filter((fact) => fact.value !== "");
}

// The words of a call to another of the user's computers (ADR 0121).

export const relayTitleOf = (op: RelayOp | undefined): string =>
	op === "read"
		? m["chat.approval.relay.title.read"]()
		: op === "spawn"
			? m["chat.approval.relay.title.spawn"]()
			: m["chat.approval.relay.title.send"]();

const relayWord = (word: string | undefined) =>
	word === "plan"
		? m["chat.approval.relay.word.plan"]()
		: word === "ask"
			? m["chat.approval.relay.word.ask"]()
			: word === "auto"
				? m["chat.approval.relay.word.auto"]()
				: word === "allow"
					? m["chat.approval.relay.word.allow"]()
					: "";

export const relayStateOf = (target: RelayCardFacts["target"]): string =>
	m["chat.approval.relay.state_value"]({
		word: relayWord(target.word),
		mode: target.agentMode ?? "",
		status: target.status ?? "",
	});

export const relayWhereOf = (where: {
	session?: string;
	workspace: string;
	computer: string;
}): string =>
	where.session
		? m["chat.approval.relay.where"]({
				session: where.session,
				workspace: where.workspace,
				computer: where.computer,
			})
		: m["chat.approval.relay.where_workspace"]({
				workspace: where.workspace,
				computer: where.computer,
			});

/** The same lines the relay card draws, in its order. */
export function relayFactsOf(view: RelayCardFacts): ApprovalFact[] {
	const facts: ApprovalFact[] = [
		{ label: m["chat.approval.fact.from"](), value: relayWhereOf(view.caller) },
		{ label: m["chat.approval.fact.to"](), value: relayWhereOf(view.target) },
	];
	if (view.target.session) {
		facts.push({ label: m["chat.approval.relay.state"](), value: relayStateOf(view.target) });
	}
	if (view.op === "read" && view.last !== undefined) {
		facts.push({
			label: m["chat.approval.fact.reads"](),
			value: m["chat.approval.fact.reads_value"]({ count: view.last }),
		});
	}
	if (view.op === "spawn") {
		facts.push({ label: m["chat.approval.fact.title"](), value: view.title ?? "" });
		facts.push({ label: m["chat.approval.fact.mode"](), value: view.mode ?? "" });
	}
	const body = view.op === "spawn" ? view.prompt : view.text;
	if (body !== undefined) {
		facts.push({
			label:
				view.op === "spawn" ? m["chat.approval.fact.prompt"]() : m["chat.approval.fact.message"](),
			value: body,
			long: true,
		});
	}
	facts.push({
		label: m["chat.approval.fact.hop"](),
		value: m["chat.approval.fact.hop_of"]({ hop: view.hop }),
	});
	return facts;
}
