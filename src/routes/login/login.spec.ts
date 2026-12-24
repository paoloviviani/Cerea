/** `GET /login` when the identity provider cannot be reached, and when it is set up wrongly. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { allowInsecureRequests, discovery } from "openid-client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const flow = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	triggerOauthFlow: flow,
}));

import { discoverViaInternal } from "#lib/server/oidcBackchannel.ts";
import { GET } from "./+server";

/** The error a discovery against `url` ends with. */
const failure = (url: string) =>
	discovery(new URL(`${url}/.well-known/openid-configuration`), "id", undefined, undefined, {
		execute: [allowInsecureRequests],
	}).then(
		() => Promise.reject(new Error("expected a failure")),
		(err: unknown) => err
	);

const internalFailure = (url: string) =>
	discoverViaInternal("https://id.example.org", url).catch((err: unknown) => err);

async function answering(status: number): Promise<{ url: string; close: () => void }> {
	const server = createServer((_req, res) => res.writeHead(status).end("no"));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => server.close(),
	};
}

const signIn = () =>
	GET({
		url: new URL("http://localhost/login?next=%2Fprojects"),
		locals: { sessionId: "s" },
		cookies: { get: () => undefined },
		request: new Request("http://localhost/login"),
	} as never);

/** An address nothing listens on. */
async function closedUrl(): Promise<string> {
	const server = await answering(200);
	server.close();
	return server.url;
}

beforeEach(() => flow.mockReset());

describe("GET /login", () => {
	it("shows the page for an unreachable provider, with a link to try again", async () => {
		const down = await answering(502);
		const closed = await closedUrl();
		try {
			for (const err of [
				await failure(closed),
				await internalFailure(closed),
				await failure(down.url),
				await internalFailure(down.url),
			]) {
				flow.mockRejectedValueOnce(err);
				const res = await signIn();
				expect(res.status).toBe(503);
				expect(res.headers.get("retry-after")).toBe("30");
				const html = await res.text();
				expect(html).toContain("Sign-in is not available right now");
				expect(html).toContain('href="/login?next=%2Fprojects"');
			}
		} finally {
			down.close();
		}
	});

	it("leaves a configuration error as it is", async () => {
		const missing = await answering(404);
		try {
			for (const err of [
				await failure(missing.url),
				await internalFailure(missing.url),
				new Error("OIDC discovery reports issuer a, not b"),
			]) {
				flow.mockRejectedValueOnce(err);
				await expect(signIn()).rejects.toBe(err);
			}
		} finally {
			missing.close();
		}
	});
});
