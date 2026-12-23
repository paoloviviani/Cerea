import { dictate } from "#lib/server/dictationRequest.ts";
import { json } from "@sveltejs/kit";

/** Dictation: the composer sends one recording as the raw body (see `dictate`). */
export async function POST({ request, locals }) {
	const text = await dictate(
		{
			contentType: request.headers.get("content-type") || "",
			declaredLength: parseInt(request.headers.get("content-length") || "0"),
			bytes: () => request.arrayBuffer(),
		},
		locals
	);
	return json({ text });
}
