/**
 * The one error shape (RFC 9457, ADR 0169 section 10) and the codes it can carry. A code is
 * stable; clients treat one they do not know by its HTTP status.
 */
import { z } from "zod";

export const ERROR_CODES = {
	invalid_request: { status: 400, title: "Invalid request" },
	invalid_cursor: { status: 400, title: "Invalid cursor" },
	unauthenticated: { status: 401, title: "Sign-in required" },
	invalid_token: { status: 401, title: "Token not valid" },
	reauth_required: { status: 401, title: "Recent sign-in required" },
	forbidden: { status: 403, title: "Not allowed" },
	forbidden_origin: { status: 403, title: "Origin not allowed" },
	file_withheld: { status: 403, title: "File withheld by a privacy rule" },
	not_found: { status: 404, title: "Not found" },
	message_not_found: { status: 404, title: "No such message" },
	method_not_allowed: { status: 405, title: "Method not allowed" },
	conflict: { status: 409, title: "Conflict" },
	open_elsewhere: { status: 409, title: "The session is open in a terminal" },
	too_many_uploads: { status: 409, title: "Too many uploads" },
	computer_offline: { status: 409, title: "The computer is offline" },
	not_supported_by_computer: { status: 409, title: "The computer's galopin cannot do this" },
	refused_by_computer: { status: 403, title: "The computer does not allow this" },
	file_changed: { status: 409, title: "The file changed on the computer" },
	file_locked: { status: 409, title: "The assistant is working on the file" },
	commit_failed: { status: 409, title: "The commit failed" },
	worktree_has_changes: { status: 409, title: "The worktree has unsaved work" },
	computer_busy: { status: 409, title: "The computer's browser is busy" },
	computer_not_confirmed: { status: 409, title: "The computer is not confirmed yet" },
	confirm_in_browser: { status: 403, title: "Confirmed only in the web interface" },
	computer_not_pending: { status: 409, title: "The computer is not waiting for confirmation" },
	computer_not_for_agents: { status: 409, title: "No coding agents on this computer" },
	connectors_unavailable: { status: 409, title: "Connectors are not available" },
	cloud_environments_unavailable: { status: 409, title: "Cloud environments are not available" },
	computer_up_to_date: { status: 409, title: "The computer is up to date" },
	upgrade_unavailable: { status: 409, title: "Cannot be upgraded from here" },
	upgrade_running: { status: 409, title: "An upgrade is running" },
	browser_headless: { status: 409, title: "The browser has no window" },
	site_blocked: { status: 403, title: "Site not allowed" },
	gone: { status: 410, title: "No longer there" },
	model_gone: { status: 410, title: "Model no longer there" },
	precondition_failed: { status: 412, title: "Precondition failed" },
	already_answered: { status: 409, title: "Already answered" },
	approval_changed: { status: 409, title: "The request changed after it was shown" },
	no_longer_waiting: { status: 409, title: "No longer waiting" },
	limit_reached: { status: 409, title: "Limit reached" },
	reply_running: { status: 409, title: "A reply is running" },
	send_mismatch: { status: 409, title: "Another message was sent with this id" },
	id_in_use: { status: 409, title: "Id in use" },
	body_too_large: { status: 413, title: "Request too large" },
	file_too_large: { status: 413, title: "File too large" },
	unsupported_media_type: { status: 415, title: "Unsupported media type" },
	unsupported_file_type: { status: 415, title: "Unsupported file type" },
	range_not_satisfiable: { status: 416, title: "Range not satisfiable" },
	rate_limited: { status: 429, title: "Too many requests" },
	internal: { status: 500, title: "Internal error" },
	upstream_error: { status: 502, title: "Upstream error" },
	unavailable: { status: 503, title: "Temporarily unavailable" },
	gateway_unavailable: { status: 503, title: "Gateway unreachable" },
	upstream_timeout: { status: 504, title: "Upstream timed out" },
	computer_did_not_answer: { status: 504, title: "The computer did not answer" },
	settings_too_large: { status: 413, title: "Settings too large" },
} as const;

/** The `detail` of a request that failed its schema; `fields` says where. */
export const CONTRACT_MISMATCH = "The request does not match the contract.";

export type ErrorCode = keyof typeof ERROR_CODES;

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

export const problemSchema = z.object({
	type: z.string().describe("A URI naming the kind of problem."),
	title: z.string(),
	status: z.number().int(),
	detail: z.string(),
	code: z.string().meta({ "x-extensible-enum": Object.keys(ERROR_CODES) }),
	requestId: z.string(),
	fields: z
		.array(z.string())
		.optional()
		.describe("For `invalid_request`: the paths of the fields that failed, such as `body.name`."),
	details: z
		.record(z.string(), z.unknown())
		.optional()
		.describe(
			"More about some problems, by `code`; ignore keys you do not know. `file_changed`: `revision`, what is on the computer now, or null when the file is no longer there. `commit_failed`: `output`, what the hook printed, and `reason`, `failed` or `timeout`. `worktree_has_changes`: `output`, what git said. `conflict` from cloud environments: `reason`, `environment_busy`, `delete_pending`, `sign_in_again` or `disk_full`. `open_elsewhere`: `agent`, and `force`, true when the same request with `force: true` goes through. `unavailable` from them: `reason`, `capacity`, `host_unsafe` or `host_unavailable`."
		),
});

export type Problem = z.infer<typeof problemSchema>;
