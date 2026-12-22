/** The download half of the transfer endpoint (ADR 0152): `Range` GET of the blob a ticket names. */
import type { RequestHandler } from "@sveltejs/kit";
import { handleDownload } from "#lib/server/transfer/download.ts";

export const GET: RequestHandler = ({ request }) => handleDownload(request);
export const HEAD: RequestHandler = ({ request }) => handleDownload(request);
