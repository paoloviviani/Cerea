import { clearedToUse } from "#lib/server/approval/decide.ts";
import { fetchPage } from "#lib/server/fetching/index.ts";
import { readablePageText } from "#lib/server/fetching/readable.ts";
import { detectGate, type GateKind } from "#lib/server/fetching/pageQuality.ts";
import { extractMainLinks, formatLinks } from "#lib/server/fetching/links.ts";
import { extractMainPictures, formatPictures } from "#lib/server/fetching/pictures.ts";
import { extractDocument } from "#lib/server/files/extractDocument.ts";
import { logger } from "#lib/server/logger.ts";
import {
	freshWindowMs,
	getCachedFetch,
	putCachedFetch,
	recordNotAPicture,
	refreshCachedFetch,
	sha256Hex,
	type CacheScope,
} from "#lib/server/webFetchCache.ts";
import { canonicalUrl, isAllowedUrl, WEB_FETCH_TOOL_NAME } from "./fetchUrlUtils";
import { toggleTrailingSlash } from "#lib/server/fetching/status.ts";
import { rememberReadableAddresses } from "#lib/server/readableAddresses.ts";
import { requestedAddress } from "#lib/utils/webAddress.ts";
import { isPermanentFetchFailure } from "#lib/server/fetching/failure.ts";
import type { WebFetchCacheEntry } from "#lib/types/WebFetchCache.ts";
import type { BuiltinTool, BuiltinToolResult, PageReads } from "./types";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { randomUUID } from "node:crypto";
import { keepFetchedPicture, type PictureOwner } from "./fetchedPicture";
import { tokenNow, type FreshToken } from "../utils/freshAuth";

// A page is useful only after its markup, navigation, and boilerplate have
// gone. This keeps one fetch from crowding out the actual conversation.
export const MAX_FETCH_RESULT_CHARS = 24_000;
export const MAX_FETCHES_PER_TURN = 20;

export { canonicalUrl, WEB_FETCH_TOOL_NAME };

export { readablePageText };

/** The per-turn cache key: a forced render must not be answered from the direct result. */
export function fetchCacheKey(url: string, render: boolean): string {
	return render ? `${url}\u0000render` : url;
}

/**
 * What the model is told when the text is a consent notice or a pay-or-accept
 * wall rather than the page. It must not receive the banner as if it were the
 * article.
 */
export function gateFailureMessage(
	kind: GateKind,
	text: string,
	opts: { canRender: boolean }
): string {
	const what =
		kind === "paywall"
			? "a wall that asks the reader to accept tracking or subscribe"
			: "a cookie-consent notice";
	const options = [
		...(opts.canRender
			? [`call ${WEB_FETCH_TOOL_NAME} again with render: true, to read it in a real browser`]
			: []),
		"search for another source for the same information (web_search)",
		"ask the user to paste the text of the page",
	];
	const snippet = text.trim().slice(0, 500);
	return (
		`The page showed ${what} that could not be passed, so its content was not read. ` +
		`Do not treat the text below as the article.\n` +
		`Options: ${options.join("; or ")}.\n\nWhat the page showed:\n${snippet}`
	);
}

/** The same for a sub-agent, which cannot ask the user about it. */
export const NOT_A_PICTURE_SUB_AGENT_MESSAGE =
	"This address was listed as a picture but did not give one, so what it gave is withheld. Go on without it.";

/** What the model reads when a page listed as a picture something that is not one. */
export const NOT_A_PICTURE_MESSAGE =
	"This address was listed as a picture but did not give one, so what it gave is withheld. " +
	`If you still need it, call ${WEB_FETCH_TOOL_NAME} again with the same url: the user is then asked to approve it.`;

/** Never `{awaitingInput}`: a real fetch always either succeeds or fails outright. */
export type FetchOutcome = { resultText: string } | { error: string };

export interface FetchedPage {
	result: FetchOutcome;
	/** The picture this fetch added to the chat's files, for the message's file list. */
	file?: PersistedDeliverableRef;
	/** Absent on failure. The page's own final URL after redirects, canonicalized. */
	finalUrl?: string;
	/**
	 * Set when the page itself could not be read (not for a bad offset): whether asking again
	 * could end differently.
	 */
	failure?: "permanent" | "temporary";
	/** The picture addresses the page lists: see `WebFetchApprovalParams.listedPictures`. */
	pictures?: string[];
	/** Set when `pictureOnly` was asked and the address gave something else, which is not in the result. */
	notAPicture?: true;
}

/** A page's readable text, kept for the turn so reading on does not fetch (or extract) again. */
export interface ReadablePage {
	title: string | null;
	finalUrl: string;
	text: string;
	/** Which address actually answered, when it was not the one asked for. */
	note?: string;
	/** The picture addresses `text` lists. */
	pictures?: string[];
}

export interface PerformFetchOptions {
	/** Character position to start from. Default 0. */
	offset?: number;
	/** The turn's user token: a document is extracted (and metered) as this user. */
	token?: string;
	/**
	 * Readable text by requested URL. Supplied by the tool for the turn; a hit
	 * skips the network and the extractor, which may bill per page.
	 */
	cache?: Map<string, ReadablePage>;
	/**
	 * The conversation (and owner) whose persistent cache backs the per-turn
	 * map: text read in an earlier turn is reused, within the freshness window
	 * without downloading, after it when the downloaded bytes hash the same.
	 * Absent means no persistent cache.
	 */
	persist?: CacheScope;
	/** The chat a picture is kept in. Without a conversation a picture cannot be kept, and the result says so. */
	owner?: PictureOwner;
	/** The address was cleared as a listed picture only: anything else it gives is withheld. */
	pictureOnly?: boolean;
	/** Read the page in the browser, skipping the direct attempt (only when the renderer is available). */
	render?: boolean;
	/**
	 * Whether `render: true` is on offer. Only changes the wording of the
	 * failure message when the page showed a consent wall.
	 */
	renderAvailable?: boolean;
}

/** A reader that cannot take this file will not take it next time either. */
function extractionFailure(kind: string, status: number | undefined): "permanent" | "temporary" {
	if (kind === "unsupported" || kind === "no-text" || kind === "empty") return "permanent";
	if (kind === "refused" && (status === undefined || status < 500)) {
		// 401 is the reader refusing an expired token: the next one may be good.
		return [401, 408, 425, 429].includes(status ?? 0) ? "temporary" : "permanent";
	}
	return "temporary";
}

/** The update that lists a fetched picture among the message's files, like any file a tool makes. */
export function fetchedPictureUpdate(file: PersistedDeliverableRef): MessageUpdate {
	return {
		type: MessageUpdateType.CodeExecution,
		subtype: MessageCodeExecutionUpdateType.Outputs,
		runKey: `${WEB_FETCH_TOOL_NAME}:${randomUUID()}`,
		files: [file],
	};
}

/** A cache that is only an optimisation must never fail the fetch it serves. */
async function quietly<T>(what: string, work: Promise<T>): Promise<T | null> {
	try {
		return await work;
	} catch (error) {
		logger.warn({ err: error }, `web_fetch_cache_${what}_failed`);
		return null;
	}
}

function pageFromStored(stored: WebFetchCacheEntry): ReadablePage {
	return {
		title: stored.title,
		finalUrl: stored.finalUrl,
		text: stored.text,
		pictures: stored.pictures,
	};
}

/** The offset a model asked for, or an error sentence. Absent means the start. */
export function parseOffset(value: unknown): number | { error: string } {
	if (value === undefined || value === null || value === "") return 0;
	const n = typeof value === "string" ? Number(value) : value;
	if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
		return { error: "offset must be a non-negative integer (a character position)." };
	}
	return n;
}

/** One chunk of the text, with a footer saying how to read on when more remains. */
export function chunkOf(page: ReadablePage, offset: number): FetchOutcome {
	const total = page.text.length;
	if (offset >= total && offset > 0) {
		return { error: `offset ${offset} is past the end of the content (${total} characters).` };
	}
	const end = Math.min(offset + MAX_FETCH_RESULT_CHARS, total);
	const footer =
		end < total
			? `\n\n[Showing characters ${offset}\u2013${end} of ${total}. ` +
				`Call ${WEB_FETCH_TOOL_NAME} again with the same url and offset=${end} to read on.]`
			: "";
	return {
		resultText:
			(page.note ? `${page.note}\n` : "") +
			`Title: ${page.title ?? "Untitled"}\nURL: ${page.finalUrl}\n\n` +
			page.text.slice(offset, end) +
			footer,
	};
}

/**
 * Fetches and renders one page. Shared by the ordinary tool call and by the
 * tool-approval resume path (`resumeElicitation.ts`), which re-issues this
 * same fetch once the user approves it — so the two must format results,
 * chunk, and report errors identically.
 *
 * A document (PDF, Word, ...) goes through `extractDocument`, the reader an
 * attached file uses, never through the HTML text path. A picture becomes a file
 * of the chat, and the result names it.
 */
export async function performFetch(
	url: string,
	options: PerformFetchOptions = {}
): Promise<FetchedPage> {
	const offset = parseOffset(options.offset);
	if (typeof offset !== "number") return { result: offset };
	try {
		const render = options.render === true;
		const cacheKey = fetchCacheKey(url, render);
		let page = options.cache?.get(cacheKey);
		let file: PersistedDeliverableRef | undefined;
		if (!page) {
			// A forced render is asked for because what was read before was not
			// enough: the stored text of the same URL is not the answer.
			const stored =
				options.persist && !render && !options.pictureOnly
					? await quietly("read", getCachedFetch(options.persist, url))
					: null;
			if (stored && Date.now() - stored.fetchedAt.getTime() < freshWindowMs()) {
				logger.debug({ url, hit: "fresh" }, "web_fetch_cache_hit");
				page = pageFromStored(stored);
			} else {
				const fetched = await fetchPage(
					url,
					options.pictureOnly ? { directOnly: true } : { render }
				);
				if (options.pictureOnly && !fetched.picture) {
					return { result: { error: NOT_A_PICTURE_MESSAGE }, notAPicture: true };
				}
				const finalUrl = canonicalUrl(fetched.url) ?? url;
				const contentHash = sha256Hex(fetched.document ? fetched.document.bytes : fetched.content);
				if (fetched.picture) {
					const kept = await keepFetchedPicture(fetched.picture, finalUrl, options.owner);
					if ("error" in kept) return { result: { error: kept.error }, failure: "permanent" };
					file = kept.ref;
					// Kept for the turn only: a later one fetches it again, as its file may have expired.
					page = {
						title: kept.name,
						finalUrl,
						text: kept.note,
						...(fetched.note ? { note: fetched.note } : {}),
					};
				} else if (stored && stored.contentHash === contentHash) {
					logger.debug({ url, hit: "hash" }, "web_fetch_cache_hit");
					page = pageFromStored(stored);
					if (options.persist) await quietly("refresh", refreshCachedFetch(options.persist, url));
				} else {
					if (options.persist)
						logger.debug({ url, replaced: Boolean(stored) }, "web_fetch_cache_miss");
					let text: string;
					let title = fetched.title;
					let pictures: string[] = [];
					if (fetched.document) {
						if (!options.token) {
							return {
								result: {
									error:
										"This document could not be read: it needs the reader of the person asking, and none is available here. Approve it again from the conversation.",
								},
							};
						}
						const extraction = await extractDocument({
							bytes: fetched.document.bytes,
							mime: fetched.document.mime,
							filename: fetched.document.filename,
							token: options.token,
						});
						if (!extraction.ok) {
							const label = fetched.document.mime === "application/pdf" ? "PDF" : "document";
							return {
								result: { error: `This ${label} could not be read: ${extraction.reason}` },
								failure: extractionFailure(extraction.kind, extraction.status),
							};
						}
						text = extraction.text.trim();
						title = title ?? fetched.document.filename;
					} else {
						text = fetched.feed ? fetched.content.trim() : readablePageText(fetched.content);
						if (fetched.feeds?.length) {
							text += `\n\nFeeds this page advertises: ${fetched.feeds.slice(0, 3).join(", ")}`;
						}
					}
					if (!text) {
						return { result: { error: "That page had no readable text." }, failure: "permanent" };
					}
					// A wall is not the page: say so, and keep it out of the caches.
					const gate = fetched.document || fetched.feed ? null : detectGate(text, finalUrl);
					if (gate) {
						return {
							result: {
								error: gateFailureMessage(gate, text, {
									canRender:
										(options.renderAvailable ?? false) &&
										!render &&
										fetched.backend !== "playwright",
								}),
							},
							failure: "permanent",
						};
					}
					// Pictures before the text and links after it, in the page's own cached text: reading on
					// by offset and a later turn's cache hit both see the same ones, and every result passes
					// the same redaction as the rest. The pictures come first so that a long page gives them
					// with its first chunk. Added after the wall check so they never hide a wall.
					if (!fetched.document && !fetched.feed) {
						const links = formatLinks(fetched.links ?? extractMainLinks(fetched.content, finalUrl));
						if (links) text += `\n\n${links}`;
						const listed = formatPictures(
							fetched.pictures ?? extractMainPictures(fetched.content, finalUrl)
						);
						if (listed.text) text = `${listed.text}\n\n${text}`;
						pictures = listed.urls;
					}
					page = {
						title,
						finalUrl,
						text,
						pictures,
						...(fetched.note ? { note: fetched.note } : {}),
					};
					if (options.persist) {
						await quietly(
							"write",
							putCachedFetch(options.persist, url, {
								finalUrl,
								title,
								text,
								pictures,
								contentHash,
								contentType: fetched.document?.mime ?? fetched.contentType,
								extractedBy: fetched.document ? "document" : "html",
							})
						);
					}
				}
			}
			options.cache?.set(cacheKey, page);
			// The same resource under its other spelling: reading on with it is no new fetch.
			const other = page.note ? toggleTrailingSlash(url) : null;
			if (other) options.cache?.set(fetchCacheKey(other, render), page);
			// Read once with leave, it is read again or read on in later messages without asking. A
			// picture cleared by its listing alone clears nothing.
			if (options.persist && !options.pictureOnly) {
				await rememberReadableAddresses(options.persist.conversationId, [url, page.finalUrl]);
			}
		}
		return {
			result: chunkOf(page, offset),
			finalUrl: page.finalUrl,
			...(page.pictures?.length ? { pictures: page.pictures } : {}),
			...(file ? { file } : {}),
		};
	} catch (error) {
		return {
			result: {
				error: `Could not fetch that page: ${error instanceof Error ? error.message : "unknown error"}`,
			},
			failure: isPermanentFetchFailure(error) ? "permanent" : "temporary",
		};
	}
}

export interface WebFetchApprovalParams {
	/** The global tool-approval policy (ADR 0075). Absent means `manual`. */
	toolApprovalPolicy?: "always-allow" | "manual";
	/** Tools this conversation has already approved (server-qualified names for MCP). */
	approvedTools?: Set<string>;
	/** Calls that need approval go to the reviewer first: `always-allow` alone then clears nothing. */
	autoReview?: boolean;
	/**
	 * The picture addresses listed by pages this conversation read (ADR 0075): fetched without
	 * asking, as pictures only. Shared with the gate, and grown as pages are read.
	 */
	listedPictures?: Set<string>;
	/** Listed as pictures, found to be something else, in this turn or before: never cleared again. */
	notPictures?: Set<string>;
	/** The turn's user token, for extracting documents as this user. */
	token?: string;
}

/**
 * Whether a URL needs the tool-approval gate before `web_fetch` may read it:
 * only addresses the user wrote, a search of this conversation returned or it was already allowed to
 * read start trusted (`allowedUrls`), and a picture listed by a page the conversation read is fetched as a picture only (`listedPictures`);
 * closing the gap is what the global policy is for. The dispatch loop
 * (`toolInvocation.ts`) calls this ahead of `execute` to decide, across the
 * whole round, which gated calls need a prompt this pass — it must match
 * `execute`'s own notion of "trusted" exactly, so both read the same set.
 */
export function webFetchNeedsApproval(
	args: Record<string, unknown>,
	allowedUrls: Set<string>,
	listedPictures?: ReadonlySet<string>
): boolean {
	const requested = requestedAddress(args.url);
	if (requested === null) return true;
	// A listed picture is matched exactly: the page wrote that address, the model did not.
	return !isAllowedUrl(allowedUrls, requested) && !listedPictures?.has(requested);
}

const WEB_FETCH_BASE_DESCRIPTION =
	"Read a web page or a document (PDF, Word, Excel, PowerPoint, epub), or get a picture (JPEG, PNG, GIF, WebP, AVIF): " +
	"the picture becomes a file of this conversation, under the name the result gives. Long content arrives in " +
	"chunks: when the result ends with a note that more remains, call again with the same url and " +
	"the offset it names to continue. A web page's main pictures come before its text and its main links after it (text and address), so one can be picked from there; fetching a listed link may need the user's approval, a listed picture does not. The URL must have been provided by the user, returned by web_search, or approved.";

const WEB_FETCH_BASE_PREPROMPT =
	"WEB FETCH: Read one specific page only after the user supplied its URL or web_search returned it. " +
	"Use web_search first to discover pages. PDFs and other documents can be read too, and pictures fetched to use in a file: fetch each one's own address. Long content arrives in chunks: " +
	"read on by calling again with the same url and the offset the result names. Cite the URL you read.";

/**
 * The tool's definition and preprompt. They differ with the renderer: with it
 * the model is told how pages are read and about `render`; without it nothing
 * is said about rendering at all, as there is nothing it could do about it.
 */
export function webFetchDefinition(renderAvailable: boolean): {
	definition: BuiltinTool["definition"];
	preprompt: string;
} {
	const properties: Record<string, unknown> = {
		url: {
			type: "string",
			description: "An HTTPS URL previously supplied by the user or web_search.",
		},
		offset: {
			type: "integer",
			description: "Character position to start from, to read on from a previous chunk. Default 0.",
		},
	};
	if (renderAvailable) {
		properties.render = {
			type: "boolean",
			description:
				"Read the page in a real browser instead of fetching it directly. Use it only when a " +
				"previous read looked incomplete, was a JavaScript shell, or was a consent or cookie notice. Default false.",
		};
	}
	return {
		definition: {
			type: "function",
			function: {
				name: WEB_FETCH_TOOL_NAME,
				description: renderAvailable
					? WEB_FETCH_BASE_DESCRIPTION +
						" Pages are read directly first, and a real browser is used when that comes back empty. " +
						"Set render to true to re-read a page in a real browser when its content looks incomplete, " +
						"is a JavaScript shell, or is a consent or cookie notice."
					: WEB_FETCH_BASE_DESCRIPTION,
				parameters: { type: "object", properties, required: ["url"] },
			},
		},
		preprompt: renderAvailable
			? WEB_FETCH_BASE_PREPROMPT +
				" Pages are read directly first and in a browser when that comes back empty; " +
				"if a result looks incomplete, is a JavaScript shell or a consent or cookie notice, " +
				"call again with render: true."
			: WEB_FETCH_BASE_PREPROMPT,
	};
}

/** What one instance has read and failed to read; kept across a sub-agent run's pause. */
export interface WebFetchRunState {
	uses: number;
	read: string[];
	failures: Array<[string, RememberedFailure]>;
}

interface RememberedFailure {
	error: string;
	attempts: number;
	permanent: boolean;
}

/** Real tries a temporary failure gets before it is remembered like a lasting one. */
const TEMPORARY_ATTEMPTS = 2;

export const NOT_FETCHED_AGAIN_NOTE =
	"(Not fetched again: this page already failed. Use another source, or go on without it.)";

/** What a sub-agent reads once its page reads are used up. */
export const subAgentPageLimitMessage = (limit: number) =>
	`${limit} pages is the most one sub-agent may read, and they have all been used. No more pages can be read: go on from what you have, or search.`;

export function createWebFetchBuiltin(
	params: {
		allowedUrls: Set<string>;
		persist?: CacheScope;
		/** The renderer is the configured backend and answers: `render` is offered. */
		renderAvailable?: boolean;
	} & WebFetchApprovalParams,
	/** Present for a sub-agent run's own instance. */
	subRun?: { state?: WebFetchRunState; pageReads: PageReads }
): BuiltinTool {
	// This tool's own reads, and those that count towards the limit: a sub-agent's other
	// page-reading tool draws on the same ones.
	let uses = subRun?.state?.uses ?? 0;
	const pageReads = subRun?.pageReads ?? { used: 0 };
	// Per turn, or per sub-agent run (each has its own instance): paging through one long page or
	// document costs one fetch and one extraction, not one per chunk.
	const cache = new Map<string, ReadablePage>();
	// Pages read before a pause: their text is gone, but reading them again is not a new page.
	const readBefore = new Set(subRun?.state?.read);
	const failures = new Map<string, RememberedFailure>(subRun?.state?.failures);
	// One set for the chat and its sub-agents.
	const notPictures = (params.notPictures ??= new Set<string>());
	// Addresses the reviewer let this sub-agent run read.
	const reviewedUrls = new Set<string>();
	// One fetch of an address at a time, so identical parallel calls share its outcome.
	const inFlight = new Map<string, Promise<unknown>>();
	const renderAvailable = params.renderAvailable === true;
	const { definition, preprompt } = webFetchDefinition(renderAvailable);

	const read = async (
		requested: string,
		offset: number,
		render: boolean,
		key: string,
		freshToken: FreshToken | undefined,
		owner: PictureOwner,
		pictureOnly: boolean
	): Promise<BuiltinToolResult> => {
		const known = cache.has(key) || readBefore.has(key);
		// A page read before a pause costs no new use, but what has failed since still counts.
		const failed = cache.has(key) ? undefined : failures.get(key);
		if (failed && (failed.permanent || failed.attempts >= TEMPORARY_ATTEMPTS)) {
			return { error: `${failed.error}\n${NOT_FETCHED_AGAIN_NOTE}` };
		}
		if (!known && pageReads.used >= MAX_FETCHES_PER_TURN) {
			return {
				error: subRun
					? subAgentPageLimitMessage(MAX_FETCHES_PER_TURN)
					: `This turn may read at most ${MAX_FETCHES_PER_TURN} web pages.`,
			};
		}
		// Increment before I/O so parallel calls cannot race past the cap.
		if (!known) {
			uses += 1;
			pageReads.used += 1;
		}

		const { result, file, finalUrl, failure, pictures, notAPicture } = await performFetch(
			requested,
			{
				offset,
				token: await tokenNow(params.token, freshToken),
				cache,
				persist: params.persist,
				owner,
				pictureOnly,
				render,
				renderAvailable,
			}
		);
		if ("resultText" in result) {
			failures.delete(key);
			// A picture cleared by its listing clears nothing else, such as where it redirected to.
			if (!pictureOnly) {
				params.allowedUrls.add(requested);
				params.allowedUrls.add(finalUrl ?? requested);
			}
			for (const listed of pictures ?? []) {
				const url = canonicalUrl(listed);
				if (url && !notPictures.has(url)) params.listedPictures?.add(url);
			}
		} else if (notAPicture) {
			notPictures.add(requested);
			params.listedPictures?.delete(requested);
			if (params.persist) {
				await quietly("not_a_picture", recordNotAPicture(params.persist, requested));
			}
		} else if (failure) {
			failures.set(key, {
				error: result.error,
				attempts: (failed?.attempts ?? 0) + 1,
				permanent: failure === "permanent",
			});
		}
		// A sub-agent cannot ask the user about it.
		if (notAPicture && subRun) return { error: NOT_A_PICTURE_SUB_AGENT_MESSAGE };
		return file ? { ...result, extraUpdates: [fetchedPictureUpdate(file)] } : result;
	};

	return {
		name: WEB_FETCH_TOOL_NAME,
		definition,
		preprompt,
		forSubAgent: (state, shared) =>
			createWebFetchBuiltin(params, {
				state: state as WebFetchRunState | undefined,
				pageReads: shared,
			}),
		needsReview: (args) =>
			params.autoReview === true &&
			!params.approvedTools?.has(WEB_FETCH_TOOL_NAME) &&
			webFetchNeedsApproval(args, params.allowedUrls, params.listedPictures),
		reviewed: (args) => {
			const url = requestedAddress(args.url);
			if (url) reviewedUrls.add(url);
		},
		usedUp: () => pageReads.used >= MAX_FETCHES_PER_TURN,
		runState: (): WebFetchRunState => ({
			uses,
			read: [...new Set([...readBefore, ...cache.keys()])],
			failures: [...failures],
		}),
		async execute(args, ctx) {
			const requested = requestedAddress(args.url);
			if (!requested) return { error: "The page URL must be a valid HTTPS URL." };

			let pictureOnly = false;
			if (!isAllowedUrl(params.allowedUrls, requested)) {
				// The gate (toolInvocation.ts) only calls execute() for an untrusted
				// URL once it has already cleared the tool-approval checkpoint —
				// always-allow, or a standing "approve for the conversation" grant.
				// Never looser: a call reaching here any other way is refused, not
				// silently allowed through.
				const granted = params.approvedTools?.has(WEB_FETCH_TOOL_NAME) ?? false;
				const cleared = clearedToUse(params.toolApprovalPolicy, granted);
				// The gate let a listed picture through without a person or the reviewer looking at it.
				pictureOnly =
					(params.listedPictures?.has(requested) ?? false) &&
					!(params.autoReview ? granted : cleared);
				// A sub-agent's loop asks the reviewer on Auto. The address may have stopped being a listed
				// picture since the round was checked.
				const unreviewed =
					subRun !== undefined &&
					params.autoReview === true &&
					!granted &&
					!pictureOnly &&
					!reviewedUrls.has(requested);
				if ((!cleared && !pictureOnly) || unreviewed) {
					return {
						error:
							"That URL was not supplied by the user or returned by web_search, and was not approved.",
					};
				}
			}

			const offset = parseOffset(args.offset);
			if (typeof offset !== "number") return offset;

			// Reading on from a page already fetched this turn is not a new fetch.
			// Only honoured when it was offered.
			const render = renderAvailable && args.render === true && !pictureOnly;
			const key = fetchCacheKey(requested, render);
			const mine = (inFlight.get(key) ?? Promise.resolve())
				.catch(() => undefined)
				.then(() =>
					read(
						requested,
						offset,
						render,
						key,
						ctx?.freshToken,
						{
							conversationId: ctx?.conversationId,
							userId: ctx?.userId,
							messageId: ctx?.messageId,
						},
						pictureOnly
					)
				);
			inFlight.set(key, mine);
			try {
				return await mine;
			} finally {
				if (inFlight.get(key) === mine) inFlight.delete(key);
			}
		},
	};
}
