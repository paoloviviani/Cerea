/**
 * A path segment that looks like a secret (a reset or magic-link token, an API key): at least 20
 * characters of [A-Za-z0-9_-] with a letter and a digit, or at least 32 hex characters. One copy,
 * imported by the server's window registry and the desktop app's window browser.
 */
function looksLikeSecret(segment: string): boolean {
	if (/^[0-9a-fA-F]{32,}$/.test(segment)) return true;
	return /^[A-Za-z0-9_-]{20,}$/.test(segment) && /[A-Za-z]/.test(segment) && /[0-9]/.test(segment);
}

/** A URL path with each secret-looking segment replaced by `…`. */
export function redactSecretSegments(pathname: string): string {
	return pathname
		.split("/")
		.map((segment) => (looksLikeSecret(segment) ? "…" : segment))
		.join("/");
}
