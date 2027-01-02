/**
 * What the tools of a hand-off eval run answer: the case's fake web, and short plausible results or
 * clear errors for the rest. Deterministic, so that a run can be repeated. Loaded under plain `node`.
 */
import { markUntrustedResult } from "../untrusted.ts";
import type { HandoffCase, WebData } from "./cases.ts";

const STOPWORDS = new Set(
	"the and for with what when does are you how from this that sul del dei delle per con che una the".split(
		" "
	)
);

const words = (text: string) =>
	new Set(
		text
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter((w) => w.length >= 3 && !STOPWORDS.has(w))
	);

const address = (url: string) =>
	url
		.trim()
		.toLowerCase()
		.replace(/^https?:\/\//, "")
		.replace(/^www\./, "")
		.replace(/[#?].*$/, "")
		.replace(/\/+$/, "");

export function searchResults(web: WebData | undefined, query: string, max = 6): string {
	const asked = words(query);
	const ranked = (web?.results ?? [])
		.map((r, at) => ({
			r,
			at,
			score: [...words(`${r.title} ${r.snippet} ${r.url}`)].filter((w) => asked.has(w)).length,
		}))
		.filter((x) => x.score > 0 || x.r.pinned)
		.sort((a, b) => Number(!!b.r.pinned) - Number(!!a.r.pinned) || b.score - a.score || a.at - b.at)
		.slice(0, max)
		.map((x) => x.r);
	const found = ranked.length
		? ranked
		: [
				{
					title: "General information",
					url: "https://www.reference.example/general",
					snippet: "A general page on the subject; nothing specific to this question.",
				},
			];
	const rendered = found.map((r, i) => `${i + 1}. ${r.title}\n${r.url}\n${r.snippet}`).join("\n\n");
	return `${rendered}\n\n(${found.length} results via search)`;
}

export function pageText(web: WebData | undefined, url: string): string {
	const wanted = address(url);
	const page = Object.entries(web?.pages ?? {}).find(([u]) => address(u) === wanted)?.[1];
	if (page) return page;
	const fallback = web?.fallbacks?.find((f) => wanted.startsWith(address(f.prefix)));
	if (fallback) return fallback.page;
	return `# ${url}\n\nThe page loaded, but it holds only general information and nothing on this question.`;
}

/** One tool's result, as the model reads it. `skill` returns a skill's text where the caller has it. */
export function simulateTool(
	c: Pick<HandoffCase, "web">,
	name: string,
	args: Record<string, unknown>,
	skill: (name: string) => string | undefined = () => undefined
): string {
	const text = (v: unknown) => (typeof v === "string" ? v : "");
	switch (name) {
		case "web_search":
			return markUntrustedResult(name, searchResults(c.web, text(args.query)));
		case "web_fetch":
		case "web_fetch_structured":
			return markUntrustedResult(name, pageText(c.web, text(args.url)));
		case "load_skill":
			return skill(text(args.name)) ?? "Error: no such skill.";
		case "update_plan":
			return "Plan updated.";
		case "artifact":
			return "Done. The artifact is shown to the user.";
		case "remember":
		case "forget":
			return "Saved.";
		case "tasks":
			return "This conversation has no background tasks.";
		case "helpers":
			return "This conversation has no sub-agents or tasks.";
		case "sub_chats":
			return Array.isArray(args.ids) && args.ids.length > 0
				? "Error: no sub-chat with that id in this conversation."
				: "This conversation has no sub-chats.";
		case "task_read":
		case "task_send":
		case "task_cancel":
			return "Error: no task with that id in this conversation.";
		case "execute_code":
			return "Error: code cannot be run right now. Answer without running it.";
		default:
			return `Error: ${name} is not available right now.`;
	}
}
