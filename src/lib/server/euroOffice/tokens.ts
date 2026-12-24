import { createHmac } from "node:crypto";
import { ObjectId } from "mongodb";
import { runSignIn } from "#lib/server/appSignIn/runSignIn.ts";
import { appSessionId } from "#lib/server/appSignIn/sessionId.ts";
import { signJwt, verifyJwt } from "./jwt";
import { euroOfficeConfig } from "./config";
import { appConfig } from "#lib/server/appConfig.ts";

/**
 * Links handed to the Document Server. Each is a JWT Cerea signs with a key only Cerea holds
 * (derived from `CHAT_SECRET_KEY` when set, else from the shared secret with a purpose label), scoped to ONE file
 * version of ONE conversation. The server presents it in the URL, and its own JWT in the
 * `Authorization` header; both must check out. No cookie is involved.
 *
 * - `file`: lets the server read that version's bytes. 15 minutes: it fetches when an editor opens
 *   (and again for a newer visitor of the same key only after its cache expired), and every open
 *   mints a new one.
 * - `callback`: lets the server report that file's saves. 24 hours: a session can stay open all day.
 *   A session left open longer than that cannot save any more (the server's report is refused and
 *   the editor must be reopened): a longer link would be a longer window for a leaked URL.
 */
export const FILE_TOKEN_SECONDS = 15 * 60;
export const CALLBACK_TOKEN_SECONDS = 24 * 60 * 60;

export interface FileScope {
	/** Conversation id. */
	cid: string;
	/** The file's name in the conversation. */
	name: string;
	/** The exact version's content hash. */
	sha: string;
	/** The message that holds the file (where a saved version is recorded). */
	mid: string;
	/** The user the session belongs to. */
	uid?: string;
	/** The app sign-in that opened the session: its links stop when it ends. */
	asid?: string;
}

type Purpose = "eo-file" | "eo-callback";

function signingKey(secret: string): string {
	const base = appConfig.CHAT_SECRET_KEY || secret;
	return createHmac("sha256", base).update("cerea:euro-office:link:v1").digest("hex");
}

export async function mintLink(purpose: Purpose, scope: FileScope): Promise<string> {
	const cfg = euroOfficeConfig();
	if (!cfg) throw new Error("Euro-Office is not configured");
	return signJwt({ ...scope, purpose }, signingKey(cfg.secret), {
		expiresInSeconds: purpose === "eo-file" ? FILE_TOKEN_SECONDS : CALLBACK_TOKEN_SECONDS,
	});
}

export async function readLink(purpose: Purpose, token: string): Promise<FileScope | null> {
	const cfg = euroOfficeConfig();
	if (!cfg) return null;
	const claims = await verifyJwt(token, signingKey(cfg.secret));
	if (!claims || claims.purpose !== purpose) return null;
	const { cid, name, sha, mid, uid, asid } = claims as Record<string, unknown>;
	if (
		typeof cid !== "string" ||
		typeof name !== "string" ||
		typeof sha !== "string" ||
		typeof mid !== "string"
	)
		return null;
	return {
		cid,
		name,
		sha,
		mid,
		...(typeof uid === "string" ? { uid } : {}),
		...(typeof asid === "string" ? { asid } : {}),
	};
}

/** False once the app sign-in that opened the session has ended. A browser's links have none. */
export async function linkSignInStands(scope: FileScope): Promise<boolean> {
	if (!scope.asid) return true;
	if (!scope.uid || !ObjectId.isValid(scope.uid)) return false;
	return Boolean(await runSignIn(new ObjectId(scope.uid), appSessionId(scope.asid)));
}

/**
 * The document key the server caches a session under: one per (conversation, file, version).
 * A saved version has a new hash, so the next open gets a new key, as the server requires; two
 * windows on the same version share one session (co-editing). An app sign-in has sessions of its
 * own, so that its end stops no browser's. Never leaves Cerea unsalted.
 */
export function documentKey(scope: Pick<FileScope, "cid" | "name" | "sha" | "asid">): string {
	const cfg = euroOfficeConfig();
	const secret = cfg?.secret ?? "";
	return createHmac("sha256", signingKey(secret))
		.update(`${scope.cid}\0${scope.name}\0${scope.sha}${scope.asid ? `\0${scope.asid}` : ""}`)
		.digest("base64url")
		.slice(0, 40);
}
