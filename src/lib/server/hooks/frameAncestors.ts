import { BROWSER_EXTENSION_ID } from "#lib/types/browserExtension.ts";

/**
 * The CSP header that decides who may frame the app. With `ALLOW_IFRAME=true` no header is
 * sent (any site may embed it); otherwise only this origin may, which is what the app's own
 * same-origin embeds need. Where the browser extension can be used (ADR 0149), its side panel
 * frames the app too: that one extension, by its fixed ID, and no other.
 *
 * A page that sends its own policy (a shared page's `'none'`) is not widened by this one: a
 * browser enforces every policy it is sent.
 */
export function frameAncestorsPolicy(allowIframe: boolean, extension = false): string | null {
	if (allowIframe) return null;
	return extension
		? `frame-ancestors 'self' chrome-extension://${BROWSER_EXTENSION_ID};`
		: "frame-ancestors 'self';";
}
