/**
 * Share links to a file an agent showed (ADR 0150 item 3): the link points into the file registry
 * (`SharedArtifact.agent.fileId`) at one version, by its digest, and keeps no copy of the bytes.
 *
 * Two rules hold the design:
 * - **Fail closed.** Every view looks the version up again, under the link's owner. A version, a
 *   file, a session or an account that is gone resolves to nothing, so the viewer gets the same
 *   404 as for any link that does not exist. The delete paths of the registry also delete the rows
 *   (`agentShares.ts`); this lookup is what makes a missed one harmless.
 * - **Same viewer.** What a viewer is served is an equivalent chat snapshot: text for a page,
 *   Markdown, a table or source, a file for Office, PDF and images. A page is bundled with the
 *   files kept with the version, with the same bundler the panel uses, and then goes through the
 *   one sandboxed document and CSP of the chat's links.
 * - **Bundled once, off the request path.** Bundling parses untrusted markup, so it never runs
 *   on a view: it runs in a worker thread with a time limit (`bundleInWorker.ts`) when a link is
 *   made or moved to another version, and the result is stored as a content-addressed blob of the
 *   owner, named by `SharedArtifact.agent.bundleSha256`. A view serves that blob, or the raw page
 *   (sandboxed all the same) when there is none.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { CAS_BUCKET, putContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import {
	deviceOwnerKeys,
	ownerFilterValue,
	userIdOfOwner,
	writeOwnerKey,
} from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { agentVersionId } from "#lib/server/transfer/agentVersionId.ts";
import { findOwnedBlob } from "#lib/server/transfer/blobRefs.ts";
import type { FileVersion, RegisteredFile } from "#lib/types/FileRegistry.ts";
import type { SharedArtifact, SharedSnapshot, ViewableShare } from "#lib/types/SharedArtifact.ts";
import { copyClassOf, isPageKind } from "#lib/utils/agentCopy.ts";
import { isHtmlDeck, type ArtifactKind } from "#lib/utils/artifacts.ts";
import { PAGE_MAX_EMITTED } from "#lib/utils/pageBundle.ts";
import { presentedCodeLanguage, presentedKindOfPath } from "#lib/utils/presentedFile.ts";
import { codeAgentsAllowedForOwner } from "#lib/server/codeEnabled.ts";
import { bundleInWorker } from "./bundleInWorker";
import { logger } from "#lib/server/logger.ts";

/** A text artifact is copied into its link; this keeps a row well under Mongo's 16 MB. */
export const MAX_SHARED_TEXT_BYTES = 4 * 1024 * 1024;

const TEXT_ARTIFACT_KINDS: readonly string[] = [
	"html",
	"svg",
	"markdown",
	"table",
	"code",
	"mermaid",
	"react",
	"slides",
];

export type AgentSnapshot = Extract<SharedSnapshot, { kind: "agent" }>;

/** What a copy of this path is shared as when the caller does not say. */
export function defaultShareType(path: string): string {
	const byPath = presentedKindOfPath(path);
	if (copyClassOf(path, byPath) !== "text") return "file";
	return byPath === "csv" ? "table" : byPath;
}

/** The file name a link carries: the last segment of the shown path. */
const nameOf = (path: string) => path.split("/").pop() || path;

/**
 * The kind a copy of this path may be shared as, or null when the path is not one Cerea kept or
 * the asked kind is not one the path can be opened as. The kind comes from the path (the version
 * records none), so a caller's word only picks among what the path allows: its own kind, source
 * (`code`, for any path with a language) or a deck (an html page).
 */
export function shareableType(path: string, type: string): ArtifactKind | "file" | null {
	const byPath = presentedKindOfPath(path);
	const klass = copyClassOf(path, byPath);
	if (klass === null) return null;
	// Office, PDF and images are files, whatever the caller calls them.
	if (klass !== "text") return type === "file" ? "file" : null;
	const allowed = new Set<string>([byPath === "csv" ? "table" : byPath]);
	if (presentedCodeLanguage(path) !== undefined) allowed.add("code");
	if (byPath === "html") allowed.add("slides");
	return allowed.has(type) && TEXT_ARTIFACT_KINDS.includes(type) ? (type as ArtifactKind) : null;
}

/**
 * The version a link or a request names: by its own id when it has one, else the first with the
 * digest of its main file.
 */
export interface VersionRef {
	sha256?: string;
	versionId?: string;
}

/** The entry and version a link names, when the owner has them: an agent session's copy. */
export async function ownedAgentVersion(
	ownerId: OwnerKey,
	fileId: ObjectId,
	{ sha256, versionId }: VersionRef
): Promise<{ file: RegisteredFile; version: FileVersion } | null> {
	const file = await collections.fileRegistry.findOne({
		_id: fileId,
		userId: await ownerFilterValue(ownerId),
	});
	if (!file || file.scope.kind !== "agentSession") return null;
	const version = file.versions.find((v) =>
		versionId ? agentVersionId(v) === versionId : v.sha256 === sha256
	);
	return version ? { file, version } : null;
}

/** The computer's name, for "Agent on <computer>" in the owner's list of links (the list words it). */
export async function agentLabel(
	ownerId: OwnerKey,
	file: Pick<RegisteredFile, "scope">
): Promise<string> {
	const deviceId = file.scope.deviceId;
	const device = ObjectId.isValid(deviceId)
		? await collections.codeDevices.findOne(
				// Devices stay keyed by the Cerea user id: look under it as well as the owner's keys.
				{ _id: new ObjectId(deviceId), userId: { $in: await deviceOwnerKeys(ownerId) } as never },
				{ projection: { name: 1 } }
			)
		: null;
	return device?.name ?? "";
}

/** The frozen reference of one version, for a new link or one updated to the latest version. */
export function agentSnapshotOf(
	file: RegisteredFile,
	version: FileVersion,
	type: ArtifactKind | "file",
	versionNumber: number
): AgentSnapshot {
	return {
		kind: "agent",
		type,
		title: nameOf(file.path),
		...(type === "code" ? { language: presentedCodeLanguage(file.path) } : {}),
		mime: version.mime,
		size: version.size,
		sha256: version.sha256,
		version: versionNumber,
	};
}

async function readBlob(ownerId: OwnerKey, sha256: string, max: number): Promise<Buffer | null> {
	const blob = (await findOwnedBlob(ownerId, sha256))?.blob;
	if (!blob || blob.length > max) return null;
	const chunks: Buffer[] = [];
	const stream = await collections.blobStore.open(CAS_BUCKET, blob.id);
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}

/** Whether a copy, opened as this kind, is a page that carries files (a page, or an html deck). */
function isBundledPage(path: string, type: string, text: string): boolean {
	const isPage = type === "html" || (type === "slides" && isHtmlDeck(text));
	return isPage && isPageKind(path, type);
}

/**
 * Bundle a page once and keep the result: the page with the files kept beside it inlined, as the
 * panel previews it, stored as the owner's content-addressed blob. Returns its digest, or null
 * when there is nothing to store (not a page, nothing was inlined) or the bundling was refused,
 * failed or ran out of time, in which case the link serves the page as it is (sandboxed all the
 * same). Never throws: a page that cannot be bundled is no reason to lose the link.
 */
export async function storeAgentBundle(
	ownerId: OwnerKey,
	file: Pick<RegisteredFile, "path">,
	version: Pick<FileVersion, "sha256" | "size" | "files">,
	type: ArtifactKind | "file"
): Promise<string | null> {
	if (type === "file" || version.size > MAX_SHARED_TEXT_BYTES) return null;
	try {
		const bytes = await readBlob(ownerId, version.sha256, MAX_SHARED_TEXT_BYTES);
		if (!bytes) return null;
		const text = bytes.toString("utf8");
		if (!isBundledPage(file.path, type, text)) return null;
		// The files kept beside the page are read here, on the request's own turn, and handed to the
		// worker: it touches nothing but memory. Bounded by the manifest's caps.
		const files: Record<string, Uint8Array> = {};
		for (const entry of version.files ?? []) {
			const content = await readBlob(ownerId, entry.sha256, entry.size);
			if (content) files[entry.relPath] = new Uint8Array(content);
		}
		const html = await bundleInWorker({
			html: text,
			path: file.path,
			deck: type === "slides",
			files,
		});
		if (html === null || html === text) return null;
		if (Buffer.byteLength(html) > PAGE_MAX_EMITTED + MAX_SHARED_TEXT_BYTES) return null;
		const stored = await putContentBlob(
			collections.blobStore,
			await writeOwnerKey(ownerId),
			Buffer.from(html),
			{
				contentType: "text/html",
			}
		);
		return stored.sha256;
	} catch (err) {
		logger.warn({ err }, "[share] could not store the bundled page of an agent file");
		return null;
	}
}

export interface MaterializeOptions {
	/**
	 * Read the content (a text link's body). The wrapper page of a page that runs needs none, only
	 * /doc and /file do; asking for none reads no blob at all.
	 */
	content?: boolean;
	/** Serve the bundled page (default); false for the download, which is the file as it was kept. */
	bundle?: boolean;
}

/**
 * The link as a viewer sees it, or null when what it points at is gone (a version, a file, a
 * session, a machine, an account) or agents are off for the deployment or the owner. Never
 * throws for a missing thing: null is the 404. Callers check who may see the link
 * (`accessFor`) before this: it does the reads.
 */
export async function materializeAgentShare(
	row: SharedArtifact,
	options: MaterializeOptions = {}
): Promise<ViewableShare | null> {
	const snapshot = row.snapshot;
	if (snapshot.kind !== "agent" || !row.agent) return null;
	// Fail closed when agents are off here or for the owner: the links are the agent's files.
	// The gateway outcome it consults is kept by Cerea user id: an owner it cannot place is refused.
	const ownerUserId = await userIdOfOwner(row.ownerId);
	if (!ownerUserId || !codeAgentsAllowedForOwner(ownerUserId)) return null;
	const found = await ownedAgentVersion(row.ownerId, row.agent.fileId, {
		sha256: snapshot.sha256,
		versionId: row.agent.versionId,
	});
	if (!found) return null;
	const { file, version } = found;
	// The type was checked when the link was made; a path that has stopped being shareable is a 404.
	if (shareableType(file.path, snapshot.type) !== snapshot.type) return null;
	// The number is the version's place in the entry now, not what it was when the link was made.
	const number = file.versions.indexOf(version) + 1;
	if (snapshot.type === "file") {
		return {
			...row,
			snapshot: {
				kind: "file",
				name: nameOf(file.path),
				mime: version.mime,
				size: version.size,
				sha256: version.sha256,
				version: number,
			},
		};
	}
	if (version.size > MAX_SHARED_TEXT_BYTES) return null;
	let content = "";
	if (options.content !== false) {
		const bytes = await readBlob(row.ownerId, version.sha256, MAX_SHARED_TEXT_BYTES);
		if (!bytes) return null;
		content = bytes.toString("utf8");
		if (
			options.bundle !== false &&
			row.agent.bundleSha256 &&
			isBundledPage(file.path, snapshot.type, content)
		) {
			// The page bundled when the link was made; a blob that is gone serves the page as it is.
			const bundle = await readBlob(
				row.ownerId,
				row.agent.bundleSha256,
				PAGE_MAX_EMITTED + MAX_SHARED_TEXT_BYTES
			);
			if (bundle) content = bundle.toString("utf8");
		}
	}
	return {
		...row,
		// What the download is named after (`downloadName`): the shown file's own name.
		artifactId: nameOf(file.path).replace(/\.[^.]+$/, ""),
		snapshot: {
			kind: "text",
			type: snapshot.type,
			title: snapshot.title,
			...(snapshot.language ? { language: snapshot.language } : {}),
			version: number,
			content,
		},
	};
}
