import { SignJWT, jwtVerify, type JWTPayload } from "jose";

/** HS256 over a shared secret: what the Document Server's JWT setting speaks. */
const key = (secret: string) => new TextEncoder().encode(secret);

export async function signJwt(
	payload: Record<string, unknown>,
	secret: string,
	options?: { expiresInSeconds?: number }
): Promise<string> {
	const jwt = new SignJWT(payload as JWTPayload).setProtectedHeader({ alg: "HS256", typ: "JWT" });
	if (options?.expiresInSeconds) {
		jwt.setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + options.expiresInSeconds);
	}
	return jwt.sign(key(secret));
}

/** The verified claims, or null for a bad signature, another algorithm or an expired token. */
export async function verifyJwt(
	token: string | undefined | null,
	secret: string
): Promise<JWTPayload | null> {
	if (!token) return null;
	try {
		const { payload } = await jwtVerify(token, key(secret), { algorithms: ["HS256"] });
		return payload;
	} catch {
		return null;
	}
}

/** `Authorization: Bearer <jwt>` → the jwt. */
export function bearerOf(header: string | null | undefined): string | null {
	const match = /^Bearer\s+(\S+)$/i.exec(header ?? "");
	return match ? match[1] : null;
}

/** What a token of the editor's own configuration (held by the browser) carries. */
const CONFIG_CLAIMS = ["document", "editorConfig"] as const;

/**
 * Whether the claims are the server's request for one file: the download token names the address it
 * fetches (`url`, or `payload.url` when the server wraps it) and that address is the file link this
 * request arrived on. The editor configuration Cerea hands the browser is signed with the same
 * secret, so a signature alone does not say who is asking: a token that carries a document or an
 * editor configuration, or that names another address, is not the server's request for this file.
 */
export function isDownloadRequestFor(claims: JWTPayload | null, linkToken: string): boolean {
	if (!claims) return false;
	const record = claims as Record<string, unknown>;
	if (CONFIG_CLAIMS.some((name) => name in record)) return false;
	const wrapped =
		record.payload && typeof record.payload === "object"
			? (record.payload as Record<string, unknown>)
			: undefined;
	if (wrapped && CONFIG_CLAIMS.some((name) => name in wrapped)) return false;
	const url = typeof wrapped?.url === "string" ? wrapped.url : record.url;
	if (typeof url !== "string") return false;
	try {
		const parsed = new URL(url);
		return parsed.pathname.endsWith(`/euro-office/file/${linkToken}`);
	} catch {
		return false;
	}
}
