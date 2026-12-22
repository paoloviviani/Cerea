/** For specs only: a PKCE pair, a code and an exchanged sign-in, made through the real store. */
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { seal } from "#lib/server/mcp/secretBox.ts";
import { grantGenerationOf } from "#lib/server/schedules/grants.ts";

import { createCode, exchangeCode, type ConsentFields, type TokenPair } from "./store.ts";
import { randomSecret } from "./secrets.ts";

export const REDIRECT = "http://127.0.0.1:53123/callback";
export const APP = "Test app";
export const allow = () => true;

export function pkce() {
	const verifier = randomSecret();
	return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** The grant the user's consent is given over; a bare one is made when there is none. */
async function grantFields(userId: ObjectId): Promise<Pick<ConsentFields, "grantGeneration">> {
	let grant = await grantGenerationOf(userId);
	if (!grant) {
		const now = new Date();
		grant = { generation: randomSecret() };
		await collections.scheduleGrants.insertOne({
			_id: new ObjectId(),
			userId,
			refreshSealed: seal("unused"),
			generation: grant.generation,
			issuedAt: now,
			createdAt: now,
			updatedAt: now,
		});
	}
	return grant.generation ? { grantGeneration: grant.generation } : {};
}

export async function makeCode(userId: ObjectId, fields: Partial<ConsentFields> = {}) {
	const { verifier, challenge } = pkce();
	const grant = "boundUntil" in fields ? {} : await grantFields(userId);
	const code = await createCode(userId, {
		appName: APP,
		deviceName: "Laptop",
		redirectUri: REDIRECT,
		state: "s",
		codeChallenge: challenge,
		authTime: new Date(),
		signedInAt: new Date(),
		...grant,
		...fields,
	});
	return { code, verifier };
}

export const exchange = (input: { code: string; verifier: string }) =>
	exchangeCode({ ...input, clientId: APP, redirectUri: REDIRECT, allowUser: allow });

export async function signIn(
	userId: ObjectId,
	fields: Partial<ConsentFields> = {}
): Promise<TokenPair> {
	const grant = await exchange(await makeCode(userId, fields));
	if (!grant.ok) throw new Error("the sign-in was refused");
	return grant.tokens;
}
