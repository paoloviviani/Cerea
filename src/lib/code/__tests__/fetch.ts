/** A stubbed `fetch` answering `/api/v3` in turn, for the panel's client specs. */
import { vi } from "vitest";

export const answers = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

export const problem = (
	status: number,
	code: string,
	detail: string,
	more: Record<string, unknown> = {}
) => answers({ status, code, detail, ...more }, status);

export function stubFetch(...responses: Response[]) {
	const calls: { url: string; method: string; body: unknown; signal?: AbortSignal | null }[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
		calls.push({
			url,
			method: init.method ?? "GET",
			body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
			signal: init.signal,
		});
		const next = responses.shift();
		if (!next) throw new Error(`unexpected fetch of ${url}`);
		return next;
	});
	return calls;
}
