/**
 * Talking to the coding-agent panel from a page, through this app's own endpoints.
 *
 * The calls go to `/api/v3`; only a cloud environment's computer is still removed at
 * `/api/v2/code/devices`. Pairing rows are brokered by Cerea
 * itself (per-user Mongo records); live agent state is forwarded to the
 * paired machine over the socket it dialled out on (spec §8). Either way
 * the browser holds no secret — putting one on the page would make every
 * extension a machine client.
 *
 * Errors carry the server's own message, written for whoever caused them, and
 * are not replaced with a generic "request failed".
 */

// The functions live by area under `code/`; everything a page needs is still imported from here.

export { CodeApiError } from "#lib/code/client.ts";
export * from "#lib/code/agents.ts";
export * from "#lib/code/files.ts";
export * from "#lib/code/git.ts";
export * from "#lib/code/schedules.ts";
export * from "#lib/code/terminals.ts";
