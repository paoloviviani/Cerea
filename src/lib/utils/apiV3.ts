/** The web interface's calls to the public API (ADR 0169, docs/dev/public-api.md). */
import { CONTRACT_MISMATCH, type ErrorCode, type Problem } from "#lib/api/v3/problem.ts";
import { m } from "#lib/paraglide/messages.js";
import { base } from "#lib/utils/base.ts";

/** A refused call. `message` is fit to show: the server's sentence, or the interface's own. */
export class ApiV3Error extends Error {
	readonly status: number;
	/** Undefined when something other than Cerea answered, such as a proxy. */
	readonly code: ErrorCode | undefined;
	/** For `invalid_request`: the fields that failed, such as `body.name`. */
	readonly fields: string[];
	/** More about the refusal, for the codes that document it, such as `file_changed`'s `revision`. */
	readonly details: Record<string, unknown>;
	/** The request was off the contract: a screen that knows the field says which. */
	readonly mismatch: boolean;

	constructor(status: number, problem: Partial<Problem> | null, fallback: string) {
		const mismatch = problem?.detail === CONTRACT_MISMATCH;
		// That sentence is for an app's author.
		super(mismatch ? m["app.not_saved"]() : problem?.detail || fallback || `status ${status}`);
		this.mismatch = mismatch;
		this.name = "ApiV3Error";
		this.status = status;
		this.code = problem?.code as ErrorCode | undefined;
		this.fields = problem?.fields ?? [];
		this.details = problem?.details ?? {};
	}
}

export interface ApiV3Options {
	method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	/** Sent as JSON. */
	body?: unknown;
	headers?: Record<string, string>;
	/** The request goes on after the page is gone; its body may be at most 64 KB. */
	keepalive?: boolean;
	signal?: AbortSignal;
	/** SvelteKit's own, in a `load`. */
	fetch?: typeof fetch;
	/** In a `load`, which runs on the server too. */
	origin?: string;
}

/** `path` begins after `/api/v3`, its ids already encoded. Resolves with the body, if there is one. */
export async function apiV3<T = void>(path: string, options: ApiV3Options = {}): Promise<T> {
	const response = await apiV3Response(path, options);
	const text = await response.text();
	if (!response.ok) throw new ApiV3Error(response.status, parsed(text), response.statusText);
	return (text ? JSON.parse(text) : undefined) as T;
}

/** The answer as it came, refused or not: for bytes, and for callers that read it themselves. */
export function apiV3Response(path: string, options: ApiV3Options = {}): Promise<Response> {
	const { method = "GET", body, signal, origin = "" } = options;
	return (options.fetch ?? fetch)(`${origin}${base}/api/v3${path}`, {
		method,
		...(body === undefined
			? options.headers
				? { headers: options.headers }
				: {}
			: {
					headers: { "Content-Type": "application/json", ...options.headers },
					body: JSON.stringify(body),
				}),
		...(options.keepalive ? { keepalive: true } : {}),
		...(signal ? { signal } : {}),
	});
}

function parsed(text: string): Partial<Problem> | null {
	try {
		const value = JSON.parse(text) as unknown;
		return value && typeof value === "object" ? (value as Partial<Problem>) : null;
	} catch {
		return null;
	}
}
