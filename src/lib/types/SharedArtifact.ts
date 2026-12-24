import type { ObjectId } from "mongodb";
import type { ArtifactKind } from "#lib/utils/artifacts.ts";
import type { Conversation } from "./Conversation";
import type { OwnerKey } from "./OwnerKey";

/** Who may open a share link (ADR 0120). */
export type ShareAudience = "signed_in" | "anyone";

/** The expiries the dialog offers, in days; `null` is never. */
export const SHARE_EXPIRY_DAYS = [7, 30, 90] as const;

/**
 * What a link shows, frozen when the link was made (or last updated to the
 * latest version). A text artifact is copied: its versions are derived from the
 * conversation's messages, so there is no immutable record to point at. A file
 * (a run's or a document tool's output) is already immutable and content
 * addressed, so it is referenced by its hash and nothing is copied.
 */
export type SharedSnapshot =
	| {
			kind: "text";
			type: ArtifactKind;
			title: string;
			language?: string;
			version: number;
			content: string;
	  }
	| {
			kind: "file";
			name: string;
			mime: string;
			size: number;
			sha256: string;
			version?: number;
	  }
	| {
			/**
			 * A file an agent showed and Cerea kept a copy of (ADR 0150 item 3): a reference to
			 * one version of a file registry entry (`SharedArtifact.agent.fileId`) by its digest,
			 * never a copy of the bytes. The link resolves at view time and fails closed when
			 * the version is gone; a viewer is served an equivalent `text` or `file` snapshot.
			 */
			kind: "agent";
			/** The chat artifact kind the copy opens as, or "file" (Office, PDF, image). */
			type: ArtifactKind | "file";
			title: string;
			language?: string;
			mime: string;
			size: number;
			sha256: string;
			version?: number;
	  };

/** The snapshots a viewer is served: a stored `agent` one is turned into one of these. */
export type ViewableSnapshot = Exclude<SharedSnapshot, { kind: "agent" }>;

/**
 * One public link to a snapshot of one artifact. The token itself is never
 * stored: only its SHA-256, which is how a request finds the row.
 */
export interface SharedArtifact {
	_id: ObjectId;
	tokenHash: string;
	ownerId: OwnerKey;
	/** The owner's display name when the link was made, for the band. */
	ownerName: string;
	/** The chat the artifact is from; absent on the link of an agent's file (`agent`). */
	conversationId?: Conversation["_id"];
	/** The chat's title, or the computer's name for a file an agent showed. */
	conversationTitle: string;
	/** A text artifact's identifier, a file's name, or an agent file's registry id. */
	artifactId: string;
	/**
	 * Set on the link of a file an agent showed: the file registry entry it points into, and for a
	 * page its markup bundled with the files kept beside it (the digest of the owner's
	 * content-addressed blob, made once when the link is made or moved; absent: the page is served
	 * as it is). The blob is deleted with the link and counts as referenced for the sweep.
	 * `versionId` (`agentVersionId`) names the version where the digest of its main file does not:
	 * absent on a link made by digest, which shows the first version that has it.
	 */
	agent?: { fileId: ObjectId; versionId?: string; bundleSha256?: string };
	snapshot: SharedSnapshot;
	audience: ShareAudience;
	/** Null is never. */
	expiresAt: Date | null;
	revokedAt: Date | null;
	/** Roughly de-duplicated per viewer per day; not exact. */
	views: number;
	createdAt: Date;
	updatedAt: Date;
}

/**
 * The deployment-wide settings row (`_id` is always "global"): the sharing switch, and the
 * administrator's "keep at most N versions per artifact" (C122) that sits beside it.
 */
export interface ShareSettings {
	_id: string;
	/** Absent until the administrator has toggled sharing: the environment's default stands. */
	enabled?: boolean;
	/** The administrator's version limit (0 = unlimited); absent: `ARTIFACT_MAX_VERSIONS` stands. */
	maxArtifactVersions?: number;
	updatedAt: Date;
}

/** A link as a viewer's page sees it: what it shows is a `text` or a `file` snapshot. */
export type ViewableShare = Omit<SharedArtifact, "snapshot"> & { snapshot: ViewableSnapshot };
