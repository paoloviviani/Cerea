/** Logic shared with a web route fails with SvelteKit's `error()`; here it becomes a problem. */
import { isHttpError } from "@sveltejs/kit";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { ApiProblem } from "./problem.ts";

const CODES: Record<number, ErrorCode> = {
	400: "invalid_request",
	403: "file_withheld",
	404: "not_found",
	409: "conflict",
	413: "file_too_large",
	415: "unsupported_file_type",
	422: "invalid_request",
	429: "rate_limited",
	501: "unavailable",
	502: "upstream_error",
	503: "unavailable",
	504: "upstream_timeout",
};

/** `overrides` names another code for a status; a status with none stays an internal error. */
export async function fromWeb<T>(
	work: () => T | Promise<T>,
	overrides: Partial<Record<number, ErrorCode>> = {}
): Promise<T> {
	try {
		return await work();
	} catch (err) {
		if (!isHttpError(err)) throw err;
		const code = overrides[err.status] ?? CODES[err.status];
		if (!code) throw new ApiProblem("internal", "Something went wrong.");
		throw new ApiProblem(code, err.body.message);
	}
}
