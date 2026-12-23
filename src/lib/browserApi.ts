/**
 * The browser's calls for opening the browser (ADR 0116, C109): the ready computers, "Open
 * browser", and the default computer, under `/api/v3/browser`; the server checks that every
 * computer named here is the caller's own.
 */
import type { BrowserComputerItem, openBrowserEndpoint } from "#lib/api/v3/browser.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
import type { z } from "zod";

export type BrowserComputer = BrowserComputerItem;

export class BrowserApiError extends Error {
	constructor(
		message: string,
		readonly status: number
	) {
		super(message);
		this.name = "BrowserApiError";
	}
}

async function send<T>(call: Promise<T>): Promise<T> {
	try {
		return await call;
	} catch (err) {
		if (!(err instanceof ApiV3Error)) throw err;
		const withStatus = (status: number) => `The request failed (${status}).`;
		throw new BrowserApiError(errorSentence(err, "", withStatus), err.status);
	}
}

/** The ready computers, the default first. Empty when browser use is off or none is ready. */
export async function listBrowserComputers(conversationId?: string): Promise<BrowserComputer[]> {
	const signal = AbortSignal.timeout(20_000);
	const computers: BrowserComputer[] = [];
	let cursor: string | null = null;
	try {
		do {
			const query = new URLSearchParams({
				limit: "100",
				...(conversationId ? { conversationId } : {}),
				...(cursor ? { cursor } : {}),
			});
			const page: { items: BrowserComputer[]; nextCursor: string | null } = await apiV3(
				`/browser/computers?${query}`,
				{ signal }
			);
			computers.push(...page.items);
			cursor = page.nextCursor;
		} while (cursor);
		return computers;
	} catch {
		return [];
	}
}

/** Opens a page on a computer. With a conversation, the page is tied to it. */
export function openBrowser(options: {
	deviceId: string;
	url?: string;
	conversationId?: string;
}): Promise<z.output<typeof openBrowserEndpoint.response>> {
	const { deviceId, ...rest } = options;
	return send(
		apiV3("/browser/open", {
			method: "POST",
			body: { computerId: deviceId, ...rest },
			signal: AbortSignal.timeout(60_000),
		})
	);
}

/** Makes a computer the default for browsing, or clears it with `null`. */
export async function setBrowserDefault(deviceId: string | null): Promise<void> {
	await send(
		apiV3("/browser/default", {
			method: "PUT",
			body: { computerId: deviceId },
			signal: AbortSignal.timeout(20_000),
		})
	);
}
