/**
 * The resumable upload half of the transfer endpoint (ADR 0152): the tus protocol, served by
 * `@tus/server` over a staging store. No session, no cookie: the ticket in `X-Transfer-Ticket`
 * is the only credential (see `hooks/handle.ts`, which answers this route before the login wall).
 */
import type { RequestHandler } from "@sveltejs/kit";
import { handleUpload } from "#lib/server/transfer/tusServer.ts";

const handle: RequestHandler = ({ request }) => handleUpload(request);

export const OPTIONS = handle;
export const HEAD = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
