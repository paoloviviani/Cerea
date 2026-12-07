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
