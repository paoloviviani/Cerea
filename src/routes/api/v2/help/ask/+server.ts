import type { RequestHandler } from "./$types";
import { streamHelpAnswer } from "#lib/server/help/ask.ts";

export const POST: RequestHandler = async ({ request, locals }) => {
	let body: {
		question?: unknown;
		modelId?: unknown;
		history?: unknown;
	};
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return new Response(JSON.stringify({ error: "Invalid request body." }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	}

	const question = typeof body.question === "string" ? body.question : "";
	const modelId = typeof body.modelId === "string" && body.modelId.trim() ? body.modelId : undefined;
	const history = Array.isArray(body.history)
		? body.history
				.filter(
					(m): m is { role: "user" | "assistant"; content: string } =>
						Boolean(m) &&
						typeof m === "object" &&
						((m as { role?: unknown }).role === "user" ||
							(m as { role?: unknown }).role === "assistant") &&
						typeof (m as { content?: unknown }).content === "string"
				)
				.slice(-4)
		: [];

	const encoder = new TextEncoder();
	const stream = new ReadableStream({
		async start(controller) {
			try {
				for await (const event of streamHelpAnswer({ question, modelId, history, locals })) {
					controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
				}
			} catch {
				controller.enqueue(
					encoder.encode(
						`${JSON.stringify({ type: "error", message: "Something went wrong. Try again." })}\n`
					)
				);
			} finally {
				controller.close();
			}
		},
	});

	return new Response(stream, {
		headers: {
			"content-type": "application/x-ndjson; charset=utf-8",
			"cache-control": "no-store",
		},
	});
};
