/**
 * The OAuth endpoints under `/api/v3` (ADR 0169, section 5). They speak OAuth's own formats (form
 * bodies, RFC 6749 errors), so they are not `apiRoute` endpoints and are not in the registry.
 */
export const OAUTH_API_ROUTE_IDS: ReadonlySet<string> = new Set([
	"/api/v3/auth/token",
	"/api/v3/auth/revoke",
]);
