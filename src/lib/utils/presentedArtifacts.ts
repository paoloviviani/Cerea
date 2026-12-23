import {
	artifactOpKey,
	isHtmlDeck,
	type ArtifactRegistry,
	type ArtifactVersion,
} from "#lib/utils/artifacts.ts";
import {
	artifactKindOfPresented,
	presentedCodeLanguage,
	presentedName,
	type PresentedFile,
} from "#lib/utils/presentedFile.ts";
import { callIdsOf } from "#lib/utils/agentCopy.ts";
import type { NotLoaded } from "#lib/utils/pageBundle.ts";
import type { AgentArtifact } from "#lib/utils/agentArtifactsApi.ts";
import type { FileArtifact, FileArtifactRegistry } from "#lib/utils/fileArtifacts.ts";

/**
 * What Cerea knows about a shown file right now, read from the computer: its
 * state and, for a page or document, its current text. `revision` is the one
 * on disk now (not the one the agent showed).
 */
export interface PresentedLive {
	state: "ok" | "gone" | "error";
	revision?: string;
	/** The current text of a shown text file once read: the file as it is. */
	text?: string;
	/** For a page (html, or an html deck): `text` bundled with the files it names, once opened. */
	previewHtml?: string;
	/** Files a page names that were not bundled into `text` (ADR 0150 item 2). */
	notLoaded?: NotLoaded[];
}

/** What Cerea kept of a shown file (ADR 0150 item 3), as the store holds it. */
export interface PresentedCopies {
	/** The computer's name, for "Agent on <computer>". */
	machine: string;
	/** The copies by path. */
	copies: Record<string, AgentArtifact | undefined>;
	/** A copy's text (and a page's bundled preview), by `copyKey`, once loaded. */
	texts: Record<string, PresentedCopyText | undefined>;
	/** A shown file the session could not keep (past a cap), by path. */
	notKept: Record<string, { callId: string } | undefined>;
}

export interface PresentedCopyText {
	text: string;
	previewHtml?: string;
	notLoaded?: NotLoaded[];
	/** The text could not be read back: the version opens empty rather than loading for ever. */
	failed?: boolean;
	/** The bytes are not valid UTF-8: the text is a lossy reading, and must never be written back. */
	lossy?: boolean;
}

/** The key of a copied version's text: the artifact and the bytes. */
export const copyKey = (artifactId: string, sha256: string) => `${artifactId}:${sha256}`;

/** The artifact identifier of a shown file: one per path, whatever the call. */
export const presentedIdentifier = (path: string) => `show:${path}`;

/** The key of a shown file's card in the registry (the call, not the path). */
export const presentedCardKey = (callId: string) => artifactOpKey(`presented:${callId}`, 0);

/**
 * The chat's artifact registry for the files an agent showed, so the chat's own
 * `ArtifactCard` and `ArtifactPanel` render them unchanged. One artifact per
 * path. Without a copy in Cerea (nothing opened yet, or a file that is not
 * kept) it has one version, the file as it is on the computer now; its cards
 * point at it, and when the file is no longer the revision the latest call
 * showed it says "changed since" and the panel shows the current file.
 *
 * With copies (ADR 0150 item 3) the versions are the copies, oldest first, each
 * "Agent on <computer>" and readable with the computer offline; when the
 * computer is reachable and its file is not what the latest copy read, the
 * current file is offered after them, as it always was. A card points at the
 * copy made for its call. The version's content is the file as it is; a page's
 * bundled form is `previewContent`, for the preview alone. Every kind the chat
 * shows as an artifact (html, svg, markdown, csv, mermaid, react, code, slides)
 * is here; images, pdfs and Office files are file artifacts (see
 * `buildPresentedFileRegistry`).
 */
export function buildPresentedRegistry(
	shown: PresentedFile[],
	live: Record<string, PresentedLive | undefined>,
	kept?: PresentedCopies,
	/** The computer is offline and Cerea's copies are known: what is not here will not come. */
	offline = false
): ArtifactRegistry {
	const registry: ArtifactRegistry = { artifacts: new Map(), byMessageOp: new Map() };
	// The latest call per path names the artifact and sets the revision "shown".
	const latest = new Map<string, PresentedFile>();
	for (const p of shown) if (artifactKindOfPresented(p.kind)) latest.set(p.path, p);
	for (const [path, p] of latest) {
		const type = artifactKindOfPresented(p.kind);
		if (!type) continue;
		const now = live[path];
		const identifier = presentedIdentifier(path);
		const loaded = now?.text !== undefined;
		const known = loaded || now?.state === "gone" || now?.state === "error";
		const unreachable = offline && !known;
		const settled = known || unreachable;
		const changed =
			now?.state === "ok" && now.revision !== undefined && now.revision !== p.revision;
		const content = now?.text ?? "";
		// A page previews bundled with its files; until that is done the preview is blank rather
		// than a flash of the page with none of them. The source stays the file as it is.
		const isPage = type === "html" || (type === "slides" && isHtmlDeck(content));
		const previewContent = isPage && loaded ? (now?.previewHtml ?? "") : undefined;
		const copy = kept?.copies[path];
		const notKept = kept?.notKept[path]?.callId === p.callId && !copy?.versions.length;
		const base = {
			identifier,
			type,
			title: presentedName(p),
			...(type === "code" ? { language: presentedCodeLanguage(path) } : {}),
			op: "create" as const,
		};
		const versions: ArtifactVersion[] = [];
		(copy?.versions ?? []).forEach((cv, i) => {
			const text = kept?.texts[copyKey(copy?.id ?? "", cv.sha256)];
			const copyIsPage = type === "html" || (type === "slides" && isHtmlDeck(text?.text ?? ""));
			versions.push({
				...base,
				content: text?.text ?? "",
				...(copyIsPage && text ? { previewContent: text.previewHtml ?? "" } : {}),
				complete: text !== undefined,
				version: i + 1,
				messageId: `presented:${cv.callId ?? p.callId}`,
				// The user's own edit, written back to the computer (ADR 0150 item 4), is "Your edits",
				// as in the chat; the agent's copies say which computer's agent made them.
				...(cv.author === "user" ? { author: "user" as const } : { agentOn: kept?.machine }),
				presented: {
					path,
					...(text?.failed
						? { state: "error" as const }
						: cv.changedSinceShown
							? { state: "changed" as const }
							: {}),
					...(text?.notLoaded?.length ? { notLoaded: text.notLoaded.map((n) => n.ref) } : {}),
				},
			});
		});
		const lastCopy = copy?.versions.at(-1);
		// The current file, offered after the copies when the computer says it is not what the
		// latest copy read. Without copies it is the artifact's only version, as before.
		const offerLive =
			versions.length === 0 ||
			(now?.state === "ok" &&
				loaded &&
				now.revision !== undefined &&
				now.revision !== lastCopy?.revision);
		if (offerLive) {
			versions.push({
				...base,
				content,
				...(previewContent !== undefined ? { previewContent } : {}),
				complete: settled || now === undefined,
				version: versions.length + 1,
				messageId: `presented:${p.callId}`,
				presented: {
					path,
					...(now?.state === "gone"
						? { state: "gone" as const }
						: now?.state === "error"
							? { state: "error" as const }
							: unreachable
								? { state: "offline" as const }
								: changed
									? { state: "changed" as const }
									: {}),
					...(now?.notLoaded?.length ? { notLoaded: now.notLoaded.map((n) => n.ref) } : {}),
					...(notKept ? { notKept: true as const } : {}),
				},
			});
		}
		registry.artifacts.set(identifier, { identifier, versions });
	}
	for (const p of shown) {
		if (!artifactKindOfPresented(p.kind)) continue;
		const versions = registry.artifacts.get(presentedIdentifier(p.path))?.versions ?? [];
		const copy = kept?.copies[p.path];
		// The copy made for this call, else the newest version.
		const own = copy?.versions.findIndex((v) => callIdsOf(v).includes(p.callId)) ?? -1;
		registry.byMessageOp.set(presentedCardKey(p.callId), {
			identifier: presentedIdentifier(p.path),
			version: own >= 0 ? own + 1 : versions.length || 1,
		});
	}
	return registry;
}

/**
 * The file artifacts of the same transcript: images, PDFs and Office files Cerea kept a copy of.
 * They open in the chat's file view (`FileArtifactView`), served from the copy; a file with no
 * copy yet has none and its card is a file card that copies on open. Keyed by the file's path,
 * the name the card looks them up by.
 */
export function buildPresentedFileRegistry(
	shown: PresentedFile[],
	kept?: PresentedCopies
): FileArtifactRegistry {
	const artifacts = new Map<string, FileArtifact>();
	for (const p of shown) {
		if (artifactKindOfPresented(p.kind) || artifacts.has(p.path)) continue;
		const copy = kept?.copies[p.path];
		if (!copy?.versions.length) continue;
		artifacts.set(p.path, {
			name: p.path,
			versions: copy.versions.map((cv, i) => ({
				name: p.path,
				size: cv.size,
				sha256: cv.sha256,
				version: i + 1,
				messageId: `presented:${cv.callId ?? p.callId}`,
				uploaded: true,
			})),
		});
	}
	return { artifacts };
}
