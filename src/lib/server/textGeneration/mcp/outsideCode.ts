const FENCED_BLOCK = /```[\s\S]*?```/g;
const INLINE_CODE_SPAN = /`[^`\n]*`/g;

/**
 * A reply without its fenced code blocks and inline code spans: markup in those is quoted, not
 * written as a call.
 */
export function outsideCode(content: string): string {
	// Remove complete fenced blocks first, then treat a fence opener with no closer as swallowing
	// the rest of the reply (a renderer would render it that way), then remove inline spans.
	let outsideFences = content.replace(FENCED_BLOCK, "");
	const unterminatedFence = outsideFences.indexOf("```");
	if (unterminatedFence !== -1) outsideFences = outsideFences.slice(0, unterminatedFence);
	return outsideFences.replace(INLINE_CODE_SPAN, "");
}
