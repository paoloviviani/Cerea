/**
 * Why the code panel's shared code refused, for both of its callers. What is thrown is SvelteKit's
 * own `error()`, so the old routes answer as they always did; the refusal it carries is what
 * `/api/v3` answers with, as a status alone does not say why.
 */
import { error, isHttpError } from "@sveltejs/kit";
import type { ErrorCode } from "#lib/api/v3/problem.ts";

export type RefusalCode = Extract<
	ErrorCode,
	| "invalid_request"
	| "not_found"
	| "conflict"
	| "open_elsewhere"
	| "approval_changed"
	| "file_changed"
	| "commit_failed"
	| "worktree_has_changes"
	| "file_too_large"
	| "unsupported_file_type"
	| "computer_offline"
	| "computer_did_not_answer"
	| "computer_not_confirmed"
	| "not_supported_by_computer"
	| "refused_by_computer"
	| "upstream_error"
>;

export interface PanelRefusal {
	code: RefusalCode;
	/** The sentence `/api/v3` sends. */
	detail: string;
	details?: Record<string, unknown>;
}

/** `status` and `message` are the old route's answer; `detail` is `message` unless given. */
export function refuse(
	status: number,
	code: RefusalCode,
	message: string,
	{ detail = message, details }: { detail?: string; details?: Record<string, unknown> } = {}
): never {
	const refusal: PanelRefusal = { code, detail, ...(details ? { details } : {}) };
	try {
		error(status, message);
	} catch (thrown) {
		throw Object.assign(thrown as object, { refusal });
	}
}

export function panelRefusal(thrown: unknown): PanelRefusal | null {
	if (!isHttpError(thrown)) return null;
	return (thrown as { refusal?: PanelRefusal }).refusal ?? null;
}
