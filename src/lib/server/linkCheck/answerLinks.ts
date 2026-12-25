import { Marked, type Token } from "marked";
import { splitArtifactSegments } from "#lib/utils/artifacts.ts";
import { linkKey } from "#lib/utils/linkKey.ts";
import { stripThink } from "#lib/utils/stripThink.ts";

// Not `utils/marked.ts`: it brings KaTeX and highlight.js with it.
const lexer = new Marked({ gfm: true });

/** The links the chat page draws in an answer, as `linkKey` forms. */
export function answerLinks(content: string): string[] {
	const prose = splitArtifactSegments(stripThink(content))
		.map((segment) => (segment.type === "text" ? segment.content : ""))
		.join("\n\n")
		// The page draws `【https://…】` as a source chip; inside code it stays code.
		.replace(/【([^【】\n]*)】/g, (chip, inner: string) => {
			const url = /https?:\/\/[^\s<>]+/i.exec(inner)?.[0];
			return url ? `<${url}>` : chip;
		});
	const keys = new Set<string>();
	lexer.walkTokens(lexer.lexer(prose), (token: Token) => {
		if (token.type !== "link") return;
		const key = linkKey(token.href);
		if (key) keys.add(key);
	});
	return [...keys];
}
