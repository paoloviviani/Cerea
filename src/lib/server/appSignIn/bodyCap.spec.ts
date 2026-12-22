/** No endpoint that takes a secret in its body reads more than 16 KB of one (ADR 0169, 0130). */
import { describe, expect, it, vi } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";

import * as token from "../../../routes/api/v3/auth/token/+server.ts";
import * as revoke from "../../../routes/api/v3/auth/revoke/+server.ts";
import * as cloudToken from "../../../routes/api/v2/code/cloud/token/+server.ts";
import * as cloudRevoke from "../../../routes/api/v2/code/cloud/revoke/+server.ts";

vi.mock("#lib/server/code/cloud/environments.ts", () => ({
	tokenForCredential: vi.fn(),
	revokeCredential: vi.fn(async () => undefined),
}));

async function send(route: { POST: RequestHandler }, type: string) {
	const taken = { bytes: 0 };
	let left = 1000;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (!left--) return controller.close();
				taken.bytes += 1024;
				controller.enqueue(new Uint8Array(1024).fill(97));
			},
		},
		{ highWaterMark: 0 }
	);
	const request = new Request("http://localhost/", {
		method: "POST",
		headers: { "content-type": type },
		body: stream,
		duplex: "half",
	} as RequestInit);
	const res = await route.POST({ request, getClientAddress: () => "192.0.2.1" } as never);
	return { status: res.status, body: await res.json(), bytes: taken.bytes };
}

const FORM = "application/x-www-form-urlencoded";

describe("an endless body", () => {
	it.each([
		["the app token endpoint", token, FORM, 400, { error: "invalid_request" }],
		["the app revoke endpoint", revoke, FORM, 400, { error: "invalid_request" }],
		["the cloud token endpoint", cloudToken, FORM, 400, { error: "unsupported_grant_type" }],
		[
			"the cloud token endpoint, as JSON",
			cloudToken,
			"application/json",
			400,
			{ error: "unsupported_grant_type" },
		],
		["the cloud revoke endpoint", cloudRevoke, FORM, 200, {}],
	])("is dropped by %s past 16 KB", async (_, route, type, status, body) => {
		const res = await send(route as { POST: RequestHandler }, type);
		expect(res.bytes).toBe(17 * 1024);
		expect(res.status).toBe(status);
		expect(res.body).toMatchObject(body);
	});
});
