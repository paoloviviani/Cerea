/**
 * A sign-in or key (`mcpTokens`) belongs to the address it was made for: what one server issued
 * is never sent to another. A row at another address counts as no sign-in; it is not deleted.
 */
import type { McpConnector, McpToken } from "#lib/types/McpConnector.ts";

/** A row from before the address was kept has none, and is accepted. */
export const signInIsFor = (
	row: Pick<McpToken, "url">,
	connector: Pick<McpConnector, "url">
): boolean => row.url === undefined || row.url === connector.url;

/** The same, as a filter: `null` also matches a row without the field. */
export const signInAt = (url: string) => ({ url: { $in: [url, null] as string[] } });
