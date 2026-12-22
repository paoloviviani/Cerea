/**
 * A public artifact link (ADR 0120): the page around what is shared. Anyone's
 * links open for everyone, on the share host when there is one; a signed-in link
 * opens on the app's origin for a visitor with a session. Markdown, tables,
 * source and files get a read-only viewer; pages that run (HTML, React, slides,
 * diagrams, SVG) get a band the artifact cannot reach and the artifact itself in
 * a sandboxed frame loaded from `./doc`.
 */
import type { RequestHandler } from "./$types";
import { countShareView, findActiveShare, viewableOf } from "#lib/server/sharing/shares.ts";
import {
	accessFor,
	notAvailable,
	prefixFor,
	signInRedirect,
	viewerOf,
} from "#lib/server/sharing/serve.ts";
import { sharedDiagrams } from "#lib/server/sharing/diagrams.ts";
import { withoutFileRefs } from "#lib/utils/documentFiles.ts";
import {
	downloadName,
	isSandboxedShare,
	publicHeaders,
	viewerPage,
	wrapperPage,
} from "#lib/server/sharing/pages.ts";

export const GET: RequestHandler = async (event) => {
	const { token } = event.params;
	const locale = event.locals.locale ?? "en";
	const row = await findActiveShare(token);
	if (!row) return notAvailable(locale);

	// Who may see it first: nothing is read for a visitor who may not.
	const access = accessFor(event, row);
	if (access === "denied") return notAvailable(locale);
	if (access === "sign_in") return signInRedirect(event);

	// A page that runs is shown by /doc: this wrapper needs only its title, so no content is read.
	const share = await viewableOf(row, { content: !isSandboxedShare(row) });
	if (!share) return notAvailable(locale);

	await countShareView(share, viewerOf(event));

	const prefix = `${prefixFor(event)}/${token}`;
	const snapshot = share.snapshot;
	const diagrams =
		snapshot.kind === "text" && snapshot.type === "markdown"
			? await sharedDiagrams(withoutFileRefs(snapshot.content))
			: undefined;
	const page = isSandboxedShare(share)
		? wrapperPage(share, `${prefix}/doc`, locale)
		: viewerPage(
				share,
				`${prefix}/file/${encodeURIComponent(downloadName(share))}`,
				locale,
				diagrams
			);
	return new Response(page.html, {
		headers: publicHeaders({
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": page.csp,
		}),
	});
};
