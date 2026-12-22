import { Server } from "@tus/server";

import { appConfig } from "#lib/server/appConfig.ts";
import { base } from "#lib/utils/base.ts";
import { finalizeUpload, StagingStore } from "./stagingStore";
import { authenticateTicket, TransferError } from "./tickets";

export const TUS_PATH = `${base}/api/v2/transfer/files`;

/**
 * The one browser origin that may call the endpoint: Cerea's own (`PUBLIC_ORIGIN`). A machine
 * sends no `Origin` and needs no CORS; with no origin configured no browser origin is allowed.
 * Never `*`: the ticket header is a credential.
 */
function allowedOrigin(origin: string): boolean {
	if (!appConfig.PUBLIC_ORIGIN) return false;
	try {
		return new URL(appConfig.PUBLIC_ORIGIN).origin === origin;
	} catch {
		return false;
	}
}

let server: Server | undefined;

/** The tus server of the upload endpoint. Every request is authenticated by its ticket alone. */
export function tusServer(): Server {
	server ??= new Server({
		path: TUS_PATH,
		datastore: new StagingStore(),
		relativeLocation: true,
		allowedOrigins: allowedOrigin,
		// A ticket makes one upload and its public id is the upload's id.
		namingFunction: async (req) =>
			(await authenticateTicket(req.headers, "upload"))._id.toHexString(),
		maxSize: async (req) => (await authenticateTicket(req.headers, "upload")).maxSize,
		onIncomingRequest: async (req, uploadId) => {
			// The HEAD of a finished upload still answers (200, Upload-Offset = size), so a machine
			// whose last PATCH answer was lost learns it is done; every other request needs an
			// unused ticket.
			const ticket = await authenticateTicket(req.headers, "upload", new Date(), {
				allowConsumed: req.method === "HEAD",
			});
			if (ticket._id.toHexString() !== uploadId)
				throw new TransferError(403, "Not this ticket's upload");
			if (ticket.consumedAt && ticket.upload?.status !== "complete")
				throw new TransferError(410, "The ticket was already used");
			// All bytes are in but storing them failed: a client told so by HEAD sends nothing more.
			const { upload } = ticket;
			if (req.method === "HEAD" && upload?.status === "open" && upload.offset === upload.size)
				await finalizeUpload(uploadId);
		},
		onUploadFinish: async (_req, upload) => {
			await finalizeUpload(upload.id);
			return {};
		},
		onResponseError: (_req, err) => {
			if (err instanceof TransferError)
				return { status_code: err.status, body: `${err.message}\n` };
			return undefined;
		},
	});
	return server;
}

/**
 * The upload endpoint: tus, plus one rule for a retried creation. A ticket makes exactly one
 * upload, so a POST for a ticket that already has one (its first answer was lost) is refused with
 * 409 and the upload's `Location`, and the machine goes on from a HEAD.
 */
export async function handleUpload(request: Request): Promise<Response> {
	if (request.method === "POST") {
		try {
			const ticket = await authenticateTicket(request.headers, "upload", new Date(), {
				allowConsumed: true,
			});
			if (ticket.upload) {
				return new Response("The upload already exists\n", {
					status: 409,
					headers: {
						"content-type": "text/plain",
						location: `${TUS_PATH}/${ticket._id.toHexString()}`,
						"tus-resumable": "1.0.0",
					},
				});
			}
		} catch (err) {
			if (err instanceof TransferError)
				return new Response(`${err.message}\n`, {
					status: err.status,
					headers: { "content-type": "text/plain" },
				});
			throw err;
		}
	}
	return tusServer().handleWeb(request);
}
