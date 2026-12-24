/**
 * A small native app (ADR 0169, section 5), as an app's author would write one: it knows the server's
 * address and the public contract, nothing of the server's code.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface Discovery {
	apiBasePath: string;
	issuer: string;
	signIn: { available: boolean; authorize: string; token: string; revoke: string };
}

export interface Tokens {
	access_token: string;
	refresh_token: string;
	token_type: string;
	expires_in: number;
	sign_in_id: string;
}

export interface Answer {
	status: number;
	body: Record<string, unknown>;
	/** Cookies the server tried to set: an app must never get one. */
	cookies: string[];
}

/** One sign-in in flight: the address for the user's browser, and what comes back to the app. */
export interface PendingSignIn {
	url: string;
	redirectUri: string;
	/** The query of the request on the loopback address, once the browser makes it. */
	callback: Promise<URLSearchParams>;
	/** Checks `state` and `iss` (RFC 9207), then exchanges the code. */
	finish(): Promise<Tokens>;
	close(): void;
}

const random = () => randomBytes(32).toString("base64url");

/**
 * The address a user typed, as the app asks it and compares it with `issuer`: https without a
 * scheme; host in lower case and punycode and no default port (the URL parser does both); no query,
 * fragment or trailing slash; the base path kept.
 */
export function serverAddress(typed: string): string {
	const text = typed.trim();
	// `host:port` would parse as a scheme of its own, so look for the slashes.
	const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error("a server address is http or https");
	}
	return url.origin + url.pathname.replace(/\/+$/, "");
}

async function read(response: Response): Promise<Answer> {
	const text = await response.text();
	let body: Record<string, unknown> = {};
	try {
		body = text ? JSON.parse(text) : {};
	} catch {
		body = { text };
	}
	return { status: response.status, body, cookies: response.headers.getSetCookie() };
}

export class NativeClient {
	tokens?: Tokens;

	private constructor(
		readonly server: string,
		readonly discovery: Discovery,
		/** Discovery as it was answered, for checking against the contract. */
		readonly discoveryAnswer: Answer,
		readonly appName: string,
		readonly deviceName: string
	) {}

	static async discover(typed: string, appName: string, deviceName: string) {
		const server = serverAddress(typed);
		const answer = await read(await fetch(`${server}/api/v3/discovery`));
		if (answer.status !== 200) throw new Error(`discovery answered ${answer.status}`);
		const discovery = answer.body as unknown as Discovery;
		// RFC 8414, section 3.3: a server naming another one as its issuer could have this app hand it
		// the other server's code. A redirect followed on the way does not change what was asked.
		if (discovery.issuer !== server) {
			throw new Error("the server's issuer is not the address asked");
		}
		if (!discovery.signIn.available) throw new Error("this server takes no app sign-ins");
		return new NativeClient(server, discovery, answer, appName, deviceName);
	}

	/** An address from discovery: a path on the server. */
	private at(path: string): string {
		return new URL(path, this.server).href;
	}

	async startSignIn(options: { maxAge?: number; signInId?: string } = {}): Promise<PendingSignIn> {
		const state = random();
		const verifier = random();
		let arrived: (query: URLSearchParams) => void;
		const callback = new Promise<URLSearchParams>((resolve) => (arrived = resolve));
		const listener = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (url.pathname !== "/callback") {
				res.writeHead(404).end();
				return;
			}
			res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
			res.end("<!doctype html><title>Back to the app</title><p>You can close this window.</p>");
			listener.close();
			arrived(url.searchParams);
		});
		await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
		const redirectUri = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/callback`;

		const url = new URL(this.at(this.discovery.signIn.authorize));
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: this.appName,
			device_name: this.deviceName,
			redirect_uri: redirectUri,
			state,
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
			...(options.maxAge !== undefined ? { max_age: String(options.maxAge) } : {}),
			...(options.signInId ? { sign_in_id: options.signInId } : {}),
		}).toString();

		return {
			url: url.href,
			redirectUri,
			callback,
			finish: async () => {
				const query = await callback;
				if (query.get("state") !== state) throw new Error("state does not match");
				if (query.get("iss") !== this.discovery.issuer) throw new Error("iss does not match");
				const code = query.get("code");
				if (!code) throw new Error(query.get("error") ?? "no code");
				const answer = await this.post(this.discovery.signIn.token, {
					grant_type: "authorization_code",
					code,
					client_id: this.appName,
					redirect_uri: redirectUri,
					code_verifier: verifier,
				});
				if (answer.status !== 200) throw new Error(`exchange answered ${answer.status}`);
				if (answer.cookies.length) throw new Error("the token endpoint set a cookie");
				this.tokens = answer.body as unknown as Tokens;
				return this.tokens;
			},
			close: () => listener.close(),
		};
	}

	private async post(path: string, form: Record<string, string>): Promise<Answer> {
		return read(await fetch(this.at(path), { method: "POST", body: new URLSearchParams(form) }));
	}

	/** The pair the app holds now. */
	held(): Tokens {
		if (!this.tokens) throw new Error("the app is not signed in");
		return this.tokens;
	}

	/** A GET with an access token, the current one unless another is given. */
	async get(path: string, accessToken = this.tokens?.access_token): Promise<Answer> {
		return read(
			await fetch(this.at(path), {
				headers: { authorization: `Bearer ${accessToken}` },
				redirect: "manual",
			})
		);
	}

	/** A request under the API's base path with the current access token, for what `get` cannot. */
	api(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("authorization", `Bearer ${this.held().access_token}`);
		return fetch(this.at(`${this.discovery.apiBasePath}${path}`), {
			...init,
			headers,
			redirect: "manual",
		});
	}

	me(accessToken?: string): Promise<Answer> {
		return this.get(`${this.discovery.apiBasePath}/me`, accessToken);
	}

	/** Rotates the refresh token; keeps the new pair when the server grants one. */
	async refresh(refreshToken = this.tokens?.refresh_token ?? ""): Promise<Answer> {
		const answer = await this.post(this.discovery.signIn.token, {
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: this.appName,
		});
		if (answer.status === 200) this.tokens = answer.body as unknown as Tokens;
		return answer;
	}

	revoke(token = this.tokens?.refresh_token ?? ""): Promise<Answer> {
		return this.post(this.discovery.signIn.revoke, { token });
	}
}
