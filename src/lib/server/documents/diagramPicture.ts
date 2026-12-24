/** One Mermaid diagram as a file to download, drawn by `mermaidRender.ts`. */
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import {
	DiagramRendererBusy,
	DiagramRendererUnavailable,
	isDiagramRendererConfigured,
	renderDiagramPictures,
} from "./mermaidRender";

export async function diagramPicture(source: string, format: "png" | "svg"): Promise<Response> {
	const unavailable = () => new ApiProblem("unavailable", "Diagrams cannot be drawn here.");
	if (!isDiagramRendererConfigured()) throw unavailable();
	const [picture] = await renderDiagramPictures([source]).catch((err) => {
		if (err instanceof DiagramRendererBusy) {
			throw new ApiProblem("rate_limited", "Other diagrams are being drawn. Try again shortly.");
		}
		if (err instanceof DiagramRendererUnavailable) throw unavailable();
		throw err;
	});
	// The reason names what in the source Mermaid could not read: the caller's own text.
	if (!picture.ok) {
		throw new ApiProblem("invalid_request", `The diagram could not be drawn. ${picture.error}`, {
			fields: ["body.source"],
		});
	}
	const body =
		format === "svg" ? new TextEncoder().encode(picture.svg) : new Uint8Array(picture.png);
	return new Response(body, {
		headers: {
			"Content-Type": format === "svg" ? "image/svg+xml" : "image/png",
			"Content-Disposition": `attachment; filename="diagram.${format}"`,
			// An SVG can carry markup: it is bytes to read, never a page of this origin.
			"Content-Security-Policy": "default-src 'none'; sandbox;",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "private, no-store",
		},
	});
}
