/** The tus 1.0 headers of `/api/v3/uploads`. */
import { ApiProblem } from "#lib/server/api/v3/problem.ts";

export const TUS_VERSION = "1.0.0";

export const tusHeaders = (extra: Record<string, string> = {}) => ({
	"tus-resumable": TUS_VERSION,
	...extra,
});

/**
 * Every tus request names the version. It also keeps another site's page from writing with the
 * user's cookie: a header it can only send after a preflight, which is never granted.
 */
export function requireTus(request: Request): void {
	if (request.headers.get("tus-resumable") !== TUS_VERSION) {
		throw new ApiProblem("precondition_failed", "Send Tus-Resumable: 1.0.0.", {
			headers: { "tus-version": TUS_VERSION },
		});
	}
}

/** A header holding a whole number of bytes. */
export function byteCount(request: Request, name: string): number {
	const value = request.headers.get(name) ?? "";
	if (!/^\d{1,15}$/.test(value)) {
		throw new ApiProblem("invalid_request", `Send ${name} as a number of bytes.`, {
			fields: [`headers.${name.toLowerCase()}`],
		});
	}
	return Number(value);
}

/** `Upload-Metadata`: `key base64value` pairs, comma-separated. */
export function parseMetadata(header: string): Map<string, string> {
	return new Map(
		header
			.split(",")
			.map((pair) => pair.trim().split(" "))
			.map(([key, value]) => [key, Buffer.from(value ?? "", "base64").toString("utf8")])
	);
}
