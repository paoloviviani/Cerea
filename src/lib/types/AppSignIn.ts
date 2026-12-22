import type { ObjectId } from "mongodb";
import type { OwnerKey } from "./OwnerKey.ts";

/** One native app's sign-in on one device (ADR 0169, section 5). Tokens are kept by hash only. */
export interface AppSignIn {
	_id: ObjectId;
	userId: OwnerKey;
	/** The name the app gave itself: not verified, only shown back to the user. */
	appName: string;
	deviceName: string;
	/** When the user really signed in (the provider's `auth_time`); missing is stale. */
	authTime?: Date;
	/** When the web session that approved this began: what a "sessions valid after" is compared with. */
	signedInAt: Date;
	createdAt: Date;
	lastUsedAt: Date;
	/** TTL: idle limit, or some time after it was ended. */
	deleteAt: Date;
	/** Set when there is no background grant: the sign-in ends with the provider's token. */
	boundUntil?: Date;
	/** The background grant's id at the last code exchange; another grant does not serve this sign-in. */
	grantGeneration?: string;
	revokedAt?: Date;
	accessHash: string;
	accessExpiresAt: Date;
	/** Hash of the part every refresh token of this sign-in shares: a spent one is recognised by it. */
	familyHash: string;
	refreshHash: string;
	previousRefreshHash?: string;
	rotatedAt?: Date;
	/** Whether the current pair has been used, which closes the retry window for the previous one. */
	pairUsed: boolean;
}

/** A consent page waiting for its click, or a one-time code waiting for its exchange. */
export interface AppSignInRequest {
	/** sha256 of the anti-forgery value or of the code. */
	_id: string;
	kind: "consent" | "code";
	userId: OwnerKey;
	/** `consent` only: the web session the page was shown to. */
	sessionId?: string;
	appName: string;
	deviceName: string;
	redirectUri: string;
	state: string;
	codeChallenge: string;
	maxAge?: number;
	/** The app sign-in being renewed. */
	renewId?: ObjectId;
	authTime?: Date;
	signedInAt?: Date;
	boundUntil?: Date;
	/** The background grant's id when the user allowed this. */
	grantGeneration?: string;
	createdAt: Date;
	expiresAt: Date;
	deleteAt: Date;
	usedAt?: Date;
	/** `code` only: the sign-in it made, and whether it was presented twice. */
	signInId?: ObjectId;
	familyHash?: string;
	reusedAt?: Date;
}
