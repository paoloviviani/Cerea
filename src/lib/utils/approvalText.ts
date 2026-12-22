/**
 * The words of an ask that the chat's cards and `GET /api/v3/approvals` both show, so that an app
 * cannot show less than the web does before the user allows something.
 */
import { m } from "#lib/paraglide/messages.js";
import { recurrenceText } from "#lib/utils/scheduleFormat.ts";
import type { ElicitationRequestPayload } from "#lib/types/McpElicitation.ts";
import type { Recurrence } from "#lib/types/Schedule.ts";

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
