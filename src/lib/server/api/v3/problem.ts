/**
 * Errors of `/api/v3`: one class and one serializer (RFC 9457, ADR 0169 section 10). The route
 * wrapper and the request hook both answer through here.
 */
import { isHttpError, isRedirect } from "@sveltejs/kit";
import { randomUUID } from "node:crypto";
import {
	ERROR_CODES,
	PROBLEM_CONTENT_TYPE,
	type ErrorCode,
	type Problem,
} from "#lib/api/v3/problem.ts";
import { panelRefusal } from "#lib/server/code/panel/refusal.ts";
import { logger } from "#lib/server/logger.ts";
import { getRequestContext } from "#lib/server/requestContext.ts";

/** What 429 and 503 tell a client to wait when the thrower did not say. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

export class ApiProblem extends Error {
	readonly status: number;
	readonly fields?: string[];
	readonly headers: Record<string, string>;
	readonly details?: Record<string, unknown>;

	constructor(
		readonly code: ErrorCode,
		detail: string = ERROR_CODES[code].title,
		options: {
			fields?: string[];
			headers?: Record<string, string>;
			details?: Record<string, unknown>;
		} = {}
	) {
		super(detail);
		this.name = "ApiProblem";
		this.status = ERROR_CODES[code].status;
		this.fields = options.fields;
		this.headers = options.headers ?? {};
		this.details = options.details;
	}
}

export function problemResponse(problem: ApiProblem): Response {
	const body: Problem = {
		type: `urn:cerea:error:${problem.code}`,
		title: ERROR_CODES[problem.code].title,
		status: problem.status,
		detail: problem.message,
		code: problem.code,
		requestId: getRequestContext()?.requestId ?? randomUUID(),
		...(problem.fields ? { fields: problem.fields } : {}),
		...(problem.details ? { details: problem.details } : {}),
	};
	const headers = new Headers({
		"content-type": PROBLEM_CONTENT_TYPE,
		"cache-control": "no-store",
		...(problem.status === 429 || problem.status === 503
			? { "retry-after": String(DEFAULT_RETRY_AFTER_SECONDS) }
			: {}),
		...(problem.status === 401 ? { "www-authenticate": "Bearer" } : {}),
		...problem.headers,
	});
	return new Response(JSON.stringify(body), { status: problem.status, headers });
}

/** The code for a status raised by `error()` or by SvelteKit itself. */
function codeForStatus(status: number): ErrorCode {
	const match = (Object.keys(ERROR_CODES) as ErrorCode[]).find(
		(code) => ERROR_CODES[code].status === status
	);
	if (status === 400) return "invalid_request";
	if (status === 401) return "unauthenticated";
	if (status === 403) return "forbidden";
	if (status === 503) return "unavailable";
	return match ?? (status < 500 ? "invalid_request" : "internal");
}

/**
 * Whatever was thrown, as a problem. An `error()` keeps the message its thrower chose; anything
 * unexpected is logged and answered without its message.
 */
export function toProblem(thrown: unknown): ApiProblem {
	if (thrown instanceof ApiProblem) return thrown;
	const refusal = panelRefusal(thrown);
	if (refusal) {
		return new ApiProblem(refusal.code, refusal.detail, { details: refusal.details });
	}
	if (isHttpError(thrown)) {
		return new ApiProblem(codeForStatus(thrown.status), thrown.body.message);
	}
	if (!isRedirect(thrown)) {
		logger.error({ err: thrown }, "api: unexpected error");
	}
	return new ApiProblem("internal", "Something went wrong.");
}
