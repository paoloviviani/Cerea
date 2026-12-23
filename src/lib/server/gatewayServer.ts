/**
 * Calling the gateway from this server, as the signed-in person.
 *
 * The browser's route to the gateway is the allowlisted forwarder under
 * `/api/v2/gateway`; this is the other half, for work the server does on its
 * own account — retrieving a project's passages before a generation, indexing a
 * finished exchange. There is no allowlist here because there is no untrusted
 * caller: the path is written in this file's callers, not received from anyone.
 *
 * It always acts as the *user*, never with a deployment-wide credential. That
 * matters more than it looks: retrieval must see exactly the knowledge bases
 * the person reading the answer can see, and a service key would see all of
 * them. Sharing a project would then leak documents, which is the one thing
 * ADR 0062 says it must not do.
 */

import { appConfig } from "#lib/server/appConfig.ts";
import { gatewayFetch, pystinoRequestIdOf } from "#lib/server/gatewayFetch.ts";

export class GatewayCallFailed extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** The gateway's error `code` (e.g. `quota_exceeded`), when the body had one. */
		readonly code?: string,
		/** The gateway's own id for the failed call (`x-pystino-request-id`), for the log. */
		readonly pystinoRequestId?: string,
		/** The `x-request-id` Cerea sent on this call (unique per call), for the log. */
		readonly requestIdSent?: string
	) {
		super(message);
		this.name = "GatewayCallFailed";
	}
}

/** The gateway did not answer within the deadline the caller set. A 504 so that
 * everything keyed on `GatewayCallFailed.status` already treats it as the
 * server-side failure it is; `elapsedMs` is for the log. */
export class GatewayTimeout extends GatewayCallFailed {
	constructor(
		readonly elapsedMs: number,
		readonly timeoutMs: number
	) {
		super(504, `The gateway did not answer within ${Math.round(timeoutMs / 1000)}s.`);
		this.name = "GatewayTimeout";
	}
}

export interface CallOptions {
	/** Give up after this long (the whole exchange, body included). Unset keeps
	 * the runtime's own default, which is what short control calls want. */
	timeoutMs?: number;
	/** Cancelled when the caller gives up (the user stopped the turn). */
	signal?: AbortSignal;
}

/** A successful non-JSON gateway response, kept as bytes for audio and files. */
export interface GatewayBinary {
	bytes: ArrayBuffer;
	contentType: string;
}

function base(): string {
	if (!appConfig.OPENAI_BASE_URL) {
		throw new GatewayCallFailed(503, "The service behind this is not set up.");
	}
	return appConfig.OPENAI_BASE_URL.replace(/\/$/, "");
}

async function call<T>(
	token: string,
	path: string,
	init: {
		method: "GET" | "POST" | "DELETE";
		body?: unknown;
		/** A multipart body (audio upload); the runtime sets the boundary header. */
		form?: FormData;
		/** Read the successful body as bytes instead of JSON. */
		responseType?: "arrayBuffer";
		headers?: Record<string, string>;
	},
	options: CallOptions = {}
): Promise<T> {
	const started = Date.now();
	let response: Response;
	try {
		response = await gatewayFetch(`${base()}/${path}`, {
			method: init.method,
			headers: {
				Authorization: `Bearer ${token}`,
				...(init.body === undefined ? {} : { "content-type": "application/json" }),
				...init.headers,
			},
			...(init.form
				? { body: init.form }
				: init.body === undefined
					? {}
					: { body: JSON.stringify(init.body) }),
			...(options.timeoutMs || options.signal
				? {
						signal: AbortSignal.any([
							...(options.timeoutMs ? [AbortSignal.timeout(options.timeoutMs)] : []),
							...(options.signal ? [options.signal] : []),
						]),
					}
				: {}),
		});
	} catch (err) {
		if (options.timeoutMs && err instanceof Error && err.name === "TimeoutError") {
			throw new GatewayTimeout(Date.now() - started, options.timeoutMs);
		}
		throw err;
	}
	if (!response.ok) {
		// The gateway's own message, which is written for whoever caused it.
		let detail = `The gateway answered ${response.status}.`;
		let code: string | undefined;
		try {
			const parsed = (await response.json()) as {
				error?: { message?: string | null; code?: string | null } | null;
			};
			if (parsed?.error?.message) detail = parsed.error.message;
			if (typeof parsed?.error?.code === "string") code = parsed.error.code;
		} catch {
			/* a non-JSON body: the status is all there is to report */
		}
		throw new GatewayCallFailed(
			response.status,
			detail,
			code,
			pystinoRequestIdOf(response).pystinoRequestId,
			pystinoRequestIdOf(response).requestIdSent
		);
	}
	if (init.responseType === "arrayBuffer") {
		try {
			const bytes = await response.arrayBuffer();
			return {
				bytes,
				contentType: response.headers.get("content-type") ?? "application/octet-stream",
			} as T;
		} catch (err) {
			if (options.timeoutMs && err instanceof Error && err.name === "TimeoutError") {
				throw new GatewayTimeout(Date.now() - started, options.timeoutMs);
			}
			throw err;
		}
	}
	try {
		return (await response.json()) as T;
	} catch (err) {
		// The deadline covers the body too: headers can arrive early and the
		// document's text still be streaming when it passes.
		if (options.timeoutMs && err instanceof Error && err.name === "TimeoutError") {
			throw new GatewayTimeout(Date.now() - started, options.timeoutMs);
		}
		throw err;
	}
}

export const gateway = {
	get: <T>(token: string, path: string, options?: CallOptions) =>
		call<T>(token, path, { method: "GET" }, options),
	post: <T>(
		token: string,
		path: string,
		body?: unknown,
		options?: CallOptions & { headers?: Record<string, string> }
	) =>
		call<T>(token, path, { method: "POST", body: body ?? {}, headers: options?.headers }, options),
	/** A multipart POST: the one audio route takes a file, not JSON. */
	postForm: <T>(
		token: string,
		path: string,
		form: FormData,
		options?: CallOptions & { headers?: Record<string, string> }
	) => call<T>(token, path, { method: "POST", form, headers: options?.headers }, options),
	/** A JSON POST whose successful response is an audio file or another binary body. */
	postBinary: <T>(
		token: string,
		path: string,
		body?: unknown,
		options?: CallOptions & { headers?: Record<string, string> }
	) =>
		call<T>(
			token,
			path,
			{ method: "POST", body: body ?? {}, responseType: "arrayBuffer", headers: options?.headers },
			options
		),
	del: <T>(token: string, path: string) => call<T>(token, path, { method: "DELETE" }),
};

export interface GatewaySearchHit {
	document_id: string;
	chunk_id: string;
	ordinal: number;
	score: number;
	text: string;
	title: string | null;
	source_ref: string | null;
}

export interface GatewayVectorStore {
	id: string;
	name: string;
	description: string;
	owned: boolean;
	role: string;
	file_counts: { in_progress: number; completed: number; failed: number; total: number };
}

export interface GatewayGroup {
	id: string;
	name: string;
}
