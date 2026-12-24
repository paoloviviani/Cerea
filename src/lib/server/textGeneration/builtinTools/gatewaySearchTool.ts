import { gatewayFetch } from "#lib/server/gatewayFetch.ts";
import { classifyGatewayError, quotaNoticeForModel } from "#lib/server/gatewayErrors.ts";
import { gateway, GatewayCallFailed } from "#lib/server/gatewayServer.ts";
import type { BuiltinTool } from "./types";
import { tokenNow } from "../utils/freshAuth";
import { appConfig } from "#lib/server/appConfig.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

/**
 * The gateway's unified search, as a builtin (`POST /v1/search`).
 *
 * One shape in, one shape out: the gateway picks the backend — the one the
 * administrator chose on Admin → Web search when the caller is granted it,
 * otherwise the caller's billing-group policy — and translates both ways, always at the
 * vendor's default depth. The per-vendor adapters this file used to carry —
 * Linkup's `q`/`depth`, Exa's `query`/`type` — are deleted, not moved: a
 * caller that speaks the dialect chooses the backend, and choosing backends
 * is exactly what the group policy takes away from it.
 *
 * **Gated on a search grant** (`/v1/models ?include=search`): a tool that is
 * offered and always fails costs the model a turn to discover that. The grant is the feature
 * switch and the permission in one. A group with no search policy answers
 * the unified route with a 404 naming the missing configuration, which
 * arrives here as a model-readable error, not an exception.
 */

export const WEB_SEARCH_TOOL_NAME = "web_search";

/**
 * The search backends this caller may use, or none.
 *
 * Read from `/v1/models?include=search` with the caller's token: search
 * backends are absent from the default list (ADR 0071) — an
 * OpenAI-compatible client reading /v1/models would present one as a chat
 * model — and asking for them by name is the opt-in. The caller's grants
 * bound what comes back, so this is per-caller by construction. A gateway
 * that cannot be asked yields none — the turn loses the tool and keeps the
 * answer, the same direction every degradation in this pipeline takes.
 */
export type SearchBackend = {
	id: string;
	/**
	 * The unified options this backend acts on (Pystino ADR 0136, its card's
	 * `search.options`). Null: an older gateway, or a card without a unified
	 * `search` object; send the basic request only.
	 */
	options: UnifiedOption[] | null;
};

export async function findSearchBackends(bearer: string): Promise<SearchBackend[]> {
	const base = appConfig.OPENAI_BASE_URL?.replace(/\/$/, "");
	if (!base) return [];
	try {
		const response = await gatewayFetch(`${base}/models?include=search`, {
			headers: { Authorization: `Bearer ${bearer}` },
			signal: AbortSignal.timeout(5_000),
		});
		if (!response.ok) return [];
		const json = (await response.json()) as {
			data?: { id?: unknown; kind?: unknown; search?: unknown }[] | null;
		};
		return (json.data ?? []).flatMap((entry) => {
			if (!entry || typeof entry.id !== "string" || entry.kind !== "search") return [];
			return [{ id: entry.id, options: cardOptions(entry.search) }];
		});
	} catch {
		return [];
	}
}

export async function findSearchModelIds(bearer: string): Promise<string[]> {
	return (await findSearchBackends(bearer)).map((backend) => backend.id);
}

/**
 * Unified-search options (Pystino ADR 0136), offered per backend.
 *
 * A search backend's card on `/v1/models?include=search` carries
 * `search: {unified, options}`: the unified options that backend acts on. The
 * field is absent on an older gateway, which answers 400 to unknown fields, so
 * an absent or null `search` means the basic request only (`query`,
 * `max_results`, `backend`) and none of these options are offered to the model.
 * Never probe by refusal: the card decides, up front.
 */
const UNIFIED_OPTIONS = [
	"include_text",
	"freshness",
	"language",
	"include_domains",
	"exclude_domains",
] as const;
export type UnifiedOption = (typeof UNIFIED_OPTIONS)[number];
const FRESHNESS = ["day", "week", "month", "year"] as const;

function cardOptions(search: unknown): UnifiedOption[] | null {
	if (!search || typeof search !== "object") return null;
	const card = search as { unified?: unknown; options?: unknown };
	if (card.unified !== true) return null;
	const listed = Array.isArray(card.options) ? card.options : [];
	return UNIFIED_OPTIONS.filter((option) => listed.includes(option));
}

/**
 * The options safe to offer for this caller's search. With a named backend,
 * that card's; without one the group policy picks the backend, so only what
 * every granted backend supports (and none if any is an older card).
 */
export function offeredSearchOptions(backends: SearchBackend[], chosen?: string): UnifiedOption[] {
	const pool = chosen ? backends.filter((backend) => backend.id === chosen) : backends;
	if (pool.length === 0 || pool.some((backend) => backend.options === null)) return [];
	return UNIFIED_OPTIONS.filter((option) =>
		pool.every((backend) => backend.options?.includes(option))
	);
}

type SearchOptions = {
	include_text?: true;
	freshness?: (typeof FRESHNESS)[number];
	language?: string;
	include_domains?: string[];
	exclude_domains?: string[];
};

function domainList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const list = value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter(Boolean)
		.slice(0, 20);
	return list.length > 0 ? list : undefined;
}

function searchOptions(parsed: Record<string, unknown>, offered: UnifiedOption[]): SearchOptions {
	const options: SearchOptions = {};
	if (parsed.include_text === true) options.include_text = true;
	const freshness = FRESHNESS.find((value) => value === parsed.freshness);
	if (freshness) options.freshness = freshness;
	if (typeof parsed.language === "string" && parsed.language.trim()) {
		options.language = parsed.language.trim().slice(0, 35);
	}
	const include = domainList(parsed.include_domains);
	if (include) options.include_domains = include;
	const exclude = domainList(parsed.exclude_domains);
	if (exclude) options.exclude_domains = exclude;
	for (const name of Object.keys(options)) {
		if (!offered.includes(name as UnifiedOption)) delete options[name as UnifiedOption];
	}
	return options;
}

const clip = (value: string, max: number) =>
	value.length > max ? `${safeSlice(value, 0, max - 1)}…` : value;

/**
 * The search backend's refusal, for the model, by the envelope's `code`
 * (ADR 0136). Fixed wording for the administrator's problems: the vendor's own
 * message (a payment challenge, an account id) is never repeated to the model.
 * Null: not a search-backend envelope; the caller keeps its generic handling.
 */
function backendFailureNotice(err: unknown): string | null {
	if (!(err instanceof GatewayCallFailed)) return null;
	switch (err.code) {
		case "payment_required":
			return "Search failed: the search backend's account needs funding. Tell the user to ask the administrator. Do not retry.";
		case "backend_rate_limited":
			return "Search failed: the search backend is rate limiting. Do not retry now; try again later or answer without searching.";
		case "backend_credentials_rejected":
			return "Search failed: the search backend rejected the gateway's credentials. Tell the user to ask the administrator. Do not retry.";
		case "search_request_rejected":
			return `Search failed: the backend refused this request as invalid (${clip(err.message, 300)}). Change the options or the query before searching again.`;
		case "backend_error":
		case "backend_challenge":
			return "Search failed: the search backend returned an error. Try again later or answer without searching.";
		default:
			return null;
	}
}

type SearchHit = {
	title?: unknown;
	url?: unknown;
	snippet?: unknown;
	text?: unknown;
	published_at?: unknown;
};

const optionSchemas: Record<UnifiedOption, Record<string, unknown>> = {
	include_text: {
		type: "boolean",
		description: "Also return page text per result. Costs more; only when snippets are not enough.",
	},
	freshness: {
		type: "string",
		enum: [...FRESHNESS],
		description: "Only results from this window back from now.",
	},
	language: {
		type: "string",
		description: "Language tag, e.g. fr. Not every backend filters on it.",
	},
	include_domains: {
		type: "array",
		items: { type: "string" },
		description: "Only these sites (up to 20), e.g. europa.eu.",
	},
	exclude_domains: {
		type: "array",
		items: { type: "string" },
		description: "Leave out these sites (up to 20).",
	},
};

export function createGatewaySearchBuiltins(params: {
	token?: string;
	/** The search backends this caller is granted, by name. */
	searchModelIds: string[];
	/**
	 * The backend the administrator chose (Admin → Web search), named in the
	 * request. The gateway accepts it only among this caller's grants; absent,
	 * the billing-group policy decides.
	 */
	backend?: string;
	/**
	 * The caller's granted backends with their unified-option cards
	 * (`findSearchBackends`). Absent or without cards: the basic request only.
	 */
	searchBackends?: SearchBackend[];
	/** Search result URLs become safe fetch targets in a later tool round. */
	allowedFetchUrls?: Set<string>;
	/** Keeps the results' addresses for the conversation's later messages. */
	rememberAddresses?: (addresses: string[]) => Promise<void>;
}): BuiltinTool[] {
	if (params.searchModelIds.length === 0) return [];
	const offered = offeredSearchOptions(params.searchBackends ?? [], params.backend);
	return [
		{
			name: WEB_SEARCH_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: WEB_SEARCH_TOOL_NAME,
					description:
						"Search the web for current information: documentation, error messages, " +
						"recent releases, anything past the training data. Returns titles, links " +
						"and snippets.",
					parameters: {
						type: "object",
						properties: {
							query: {
								type: "string",
								description: "3-8 precise keywords, not a sentence.",
							},
							max_results: {
								type: "number",
								description: "1-10 results. Fewer is usually enough.",
							},
							...Object.fromEntries(
								Object.entries(optionSchemas).filter(([name]) =>
									offered.includes(name as UnifiedOption)
								)
							),
						},
						required: ["query"],
					},
				},
			},
			preprompt:
				`WEB SEARCH: ${WEB_SEARCH_TOOL_NAME} is how you reach the live web — for facts past your ` +
				`training data, error messages, recent releases, current documentation. Prefer 3-8 precise ` +
				`keywords over full sentences, and cite the link you used. Do not search for what this ` +
				`conversation already established.`,
			async execute(args, ctx) {
				const parsed = args as Record<string, unknown>;
				const query = String(parsed.query ?? "").trim();
				if (!query) return { error: "The search needs a query." };
				if (!params.token) return { error: "No search credential for this session." };

				const max = Math.min(10, Math.max(1, Number(parsed.max_results) || 5));
				const asked = searchOptions(parsed, offered);
				const ignored = Object.keys(parsed).filter(
					(name) => (UNIFIED_OPTIONS as readonly string[]).includes(name) && !(name in asked)
				);
				try {
					// The gateway's own shape, through the unified route; the
					// backend it ran is named back because one search never
					// mixes backends and the citation should say which ran.
					type Answer = {
						results?: SearchHit[];
						backend?: unknown;
						warnings?: unknown;
					};
					const token = await tokenNow(params.token, ctx?.freshToken);
					const answer = await gateway.post<Answer>(token, "search", {
						query,
						max_results: max,
						...(params.backend ? { backend: params.backend } : {}),
						...asked,
					});
					const results = Array.isArray(answer.results)
						? answer.results.flatMap((entry) => {
								if (!entry || typeof entry.url !== "string" || !entry.url) return [];
								return [
									{
										title: typeof entry.title === "string" ? entry.title : "untitled",
										url: entry.url,
										snippet: typeof entry.snippet === "string" ? entry.snippet : "",
										text: typeof entry.text === "string" ? entry.text : "",
										published: typeof entry.published_at === "string" ? entry.published_at : "",
									},
								];
							})
						: [];
					const found: string[] = [];
					for (const result of results) {
						try {
							const url = new URL(result.url);
							if (url.protocol === "https:") found.push(url.href);
						} catch {
							// A malformed vendor result is not a fetch capability.
						}
					}
					for (const address of found) params.allowedFetchUrls?.add(address);
					await params.rememberAddresses?.(found);
					const notes: string[] = [];
					if (Array.isArray(answer.warnings)) {
						for (const warning of answer.warnings.slice(0, 5)) {
							if (typeof warning === "string" && warning.trim())
								notes.push(clip(warning.trim(), 200));
						}
					}
					if (ignored.length > 0) {
						notes.push(`this search backend does not support ${ignored.join(", ")}; not applied`);
					}
					const noteText = notes.length > 0 ? `\n\nNotes: ${notes.join("; ")}` : "";
					if (results.length === 0) {
						return { resultText: `No results. Try different keywords.${noteText}` };
					}
					const backend =
						typeof answer.backend === "string" && answer.backend ? answer.backend : "search";
					const rendered = results
						.map((hit, index) => {
							const parts = [
								`${index + 1}. ${hit.title}`,
								hit.url,
								hit.published ? `Published: ${hit.published.slice(0, 10)}` : "",
								hit.snippet,
								hit.text ? `Page text:\n${clip(hit.text, 4000)}` : "",
							];
							return parts.filter(Boolean).join("\n");
						})
						.join("\n\n");
					return {
						resultText: `${rendered}\n\n(${results.length} results via ${backend})${noteText}`,
					};
				} catch (err) {
					// Model-readable failure: a refused ceiling, a group with no
					// search policy, or a degraded backend is information the
					// model can act on ("say you could not search"), not an
					// exception to end the turn on. A gateway with unified
					// search names the backend's refusal by code; an older one
					// puts the vendor's own message in the text.
					const notice = backendFailureNotice(err);
					if (notice) return { error: notice };
					const message =
						err instanceof GatewayCallFailed ? err.message : "The search backend is unavailable.";
					const failure = classifyGatewayError(err);
					if (failure.kind === "quota") {
						return { error: `Search failed. ${quotaNoticeForModel(failure)}` };
					}
					return { error: `Search failed: ${message}` };
				}
			},
		},
	];
}
