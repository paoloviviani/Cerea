export type HelpComponent =
	| "chat"
	| "galopin"
	| "pystino"
	| "kit"
	| "desktop"
	| "connectors"
	| "knowledge"
	| "office"
	| "browser"
	| "sandbox"
	| "admin"
	| "dev";

export type HelpAudience = "user" | "operator" | "developer";

export interface HelpEntry {
	id: string;
	title: string;
	section: string;
	category: string;
	component: HelpComponent;
	audience: HelpAudience;
	headings: string[];
	text: string;
	keywords: string[];
	route: string;
	source: string;
}

export interface HelpKb {
	version: number;
	generatedAt: string;
	stats: {
		documents: number;
		entries: number;
		categories: number;
		components: number;
	};
	categories: string[];
	components: HelpComponent[];
	entries: HelpEntry[];
}

export interface HelpSearchResult extends HelpEntry {
	score: number;
	snippet: string;
	matchMode?: "lexical" | "vector" | "hybrid";
}

export interface HelpSourceCitation {
	id: string;
	title: string;
	section: string;
	category: string;
	component: HelpComponent;
	route: string;
	snippet: string;
}

export type HelpAskEvent =
	| { type: "sources"; sources: HelpSourceCitation[]; modelId?: string }
	| { type: "token"; text: string }
	| { type: "fallback"; reason: "no-model" | "empty-response" }
	| { type: "done" }
	| { type: "error"; message: string };
