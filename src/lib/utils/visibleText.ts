/**
 * Text of an approval, where every character must be seen: controls, characters that reorder text and
 * characters that draw nothing are written out as ⟨U+202E⟩. It changes only what is drawn, never what
 * is sent. The rules are the native app's (`PlainText.visible`). Other spaces than the plain one are
 * left: macOS puts one in the names of its screenshots.
 */

/** Controls, format characters, separators, private and unassigned code points, fillers and the
 * empty Braille cell. */
const HIDDEN = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]$/u;

/** The joiner and the style selector inside an emoji are left alone. */
function partOfEmoji(chars: string[], i: number): boolean {
	const emoji = (j: number): boolean => {
		const code = chars[j]?.codePointAt(0);
		if (code === undefined) return false;
		if (code === 0xfe0f || (code >= 0x1f3fb && code <= 0x1f3ff)) return emoji(j - 1);
		return code > 0x2000 && /\p{Emoji}/u.test(chars[j]);
	};
	if (chars[i] === "\u200D") return emoji(i - 1) && emoji(i + 1);
	if (chars[i] === "\uFE0F") return i > 0 && /\p{Emoji}/u.test(chars[i - 1]);
	return false;
}

export function visibleText(text: string): string {
	const chars = Array.from(text);
	return chars
		.map((char, i) => {
			if (char === "\n" || char === "\t") return char;
			// A Windows line end.
			if (char === "\r" && chars[i + 1] === "\n") return "";
			if (!HIDDEN.test(char) || partOfEmoji(chars, i)) return char;
			const code = (char.codePointAt(0) ?? 0).toString(16).toUpperCase();
			return `⟨U+${code.padStart(4, "0")}⟩`;
		})
		.join("");
}
