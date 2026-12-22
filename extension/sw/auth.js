/**
 * Sign-in with the identity provider's device flow on the same public client galopin uses
 * (ADR 0149 decision 9), and the tokens' renewal. Tokens live in `chrome.storage.local`, are
 * never logged and never reach a page.
 */

import { isSecureUrl } from "../shared/url.js";

const KEY = "auth";
const PENDING = "device";
const WANTED_SCOPES = "openid profile email groups offline_access";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** Refresh at this share of the token's lifetime (PROTOCOL.md §3). */
export const REFRESH_AT = 0.7;

export class AuthError extends Error {
	/** @param {string} code @param {string} message */
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

/**
 * @typedef {object} Discovery
 * @property {string} token_endpoint
 * @property {string} [device_authorization_endpoint]
 * @property {string} [revocation_endpoint]
 * @property {string[]} [scopes_supported]
 *
 * @typedef {object} Credential
 * @property {string} issuer
 * @property {string} clientId
 * @property {string} tokenEndpoint
 * @property {string} [revocationEndpoint]
 * @property {string} accessToken
 * @property {string} refreshToken
 * @property {number} issuedAt ms
 * @property {number} expiresAt ms
 * @property {string} machineId a new one for every sign-in
 *
 * @typedef {object} Pending a device flow waiting for the user
 * @property {string} issuer
 * @property {string} clientId
 * @property {string} tokenEndpoint
 * @property {string} [revocationEndpoint]
 * @property {string} deviceCode
 * @property {string} userCode
 * @property {string} verificationUri
 * @property {number} intervalMs
 * @property {number} expiresAt ms
 */

/** @param {string} scopes @param {string[] | undefined} supported */
export function requestScopes(scopes, supported) {
	const wanted = scopes.split(" ");
	if (!supported?.length) return scopes;
	return wanted.filter((s) => s === "openid" || supported.includes(s)).join(" ");
}

export class Auth {
	/**
	 * @param {object} deps
	 * @param {typeof chrome} deps.api
	 * @param {typeof fetch} [deps.fetch]
	 * @param {() => number} [deps.now]
	 * @param {(ms: number) => Promise<void>} [deps.sleep]
	 */
	constructor({ api, fetch: fetchImpl, now, sleep }) {
		this.api = api;
		this.fetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));
		this.now = now ?? (() => Date.now());
		this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
		/** @type {Promise<Credential> | null} */
		this.refreshing = null;
		/** @type {AbortController | null} */
		this.polling = null;
		/** Sign-out and a new sign-in make an in-flight refresh stale. */
		this.generation = 0;
	}

	/** @returns {Promise<Credential | null>} */
	async credential() {
		return /** @type {Credential | null} */ ((await this.api.storage.local.get(KEY))[KEY] ?? null);
	}

	/** @returns {Promise<Pending | null>} */
	async pending() {
		return /** @type {Pending | null} */ (
			(await this.api.storage.session.get(PENDING))[PENDING] ?? null
		);
	}

	/**
	 * The provider's metadata. The endpoints must be https (or on this computer).
	 *
	 * @param {string} issuer
	 * @returns {Promise<Discovery>}
	 */
	async discover(issuer) {
		const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
		let doc;
		try {
			const response = await this.fetch(url);
			if (!response.ok) throw new Error(String(response.status));
			doc = await response.json();
		} catch {
			throw new AuthError("unreachable", "Could not reach the sign-in service. Try again.");
		}
		for (const key of ["token_endpoint", "device_authorization_endpoint", "revocation_endpoint"]) {
			const value = doc?.[key];
			if (value !== undefined && !isSecureUrl(new URL(value))) {
				throw new AuthError("insecure", "The sign-in service does not use a secure address.");
			}
		}
		if (!doc?.token_endpoint) {
			throw new AuthError("unreachable", "The sign-in service did not answer as expected.");
		}
		return doc;
	}

	/**
	 * Asks the provider for a code to show the user.
	 *
	 * @param {{ issuer: string, clientId: string, discovery: Discovery }} options
	 * @returns {Promise<Pending>}
	 */
	async startDeviceFlow({ issuer, clientId, discovery }) {
		const endpoint = discovery.device_authorization_endpoint;
		if (!endpoint) {
			throw new AuthError(
				"no_device_flow",
				"This Cerea cannot sign in a browser extension. Ask your administrator."
			);
		}
		const { status, body } = await this.#form(endpoint, {
			client_id: clientId,
			scope: requestScopes(WANTED_SCOPES, discovery.scopes_supported),
		});
		if (status !== 200 || !body.device_code || !body.user_code || !body.verification_uri) {
			throw new AuthError("failed", "Could not start signing in. Try again.");
		}
		const verificationUri = body.verification_uri_complete || body.verification_uri;
		if (!/^https?:$/.test(new URL(verificationUri).protocol)) {
			throw new AuthError("failed", "The sign-in service gave an address that cannot be opened.");
		}
		/** @type {Pending} */
		const pending = {
			issuer,
			clientId,
			tokenEndpoint: discovery.token_endpoint,
			revocationEndpoint: discovery.revocation_endpoint,
			deviceCode: body.device_code,
			userCode: body.user_code,
			verificationUri,
			intervalMs: (Number(body.interval) || 5) * 1000,
			expiresAt: this.now() + (Number(body.expires_in) || 600) * 1000,
		};
		await this.api.storage.session.set({ [PENDING]: pending });
		return pending;
	}

	/**
	 * Waits for the user to approve. Kept in session storage, so a restarted service worker picks
	 * the wait up again. Resolves with the credential, or throws an `AuthError`.
	 *
	 * @returns {Promise<Credential>}
	 */
	async pollDeviceFlow() {
		this.polling?.abort();
		const controller = new AbortController();
		this.polling = controller;
		let pending = await this.pending();
		let failures = 0;
		for (;;) {
			if (!pending || controller.signal.aborted) throw new AuthError("cancelled", "Cancelled.");
			if (this.now() >= pending.expiresAt) {
				await this.cancelDeviceFlow();
				throw new AuthError("expired", "The code expired. Sign in again.");
			}
			await this.sleep(Math.min(pending.intervalMs * 2 ** failures, 30000));
			if (controller.signal.aborted) throw new AuthError("cancelled", "Cancelled.");
			let response;
			try {
				response = await this.#form(pending.tokenEndpoint, {
					grant_type: DEVICE_GRANT,
					device_code: pending.deviceCode,
					client_id: pending.clientId,
				});
			} catch {
				failures = Math.min(failures + 1, 3);
				continue;
			}
			if (controller.signal.aborted) throw new AuthError("cancelled", "Cancelled.");
			const { status, body } = response;
			if (status === 200 && body.access_token) {
				if (!body.refresh_token) {
					await this.cancelDeviceFlow();
					throw new AuthError(
						"no_refresh",
						"The sign-in service did not let this browser stay signed in. Ask your administrator."
					);
				}
				const credential = this.#credential(pending, body, crypto.randomUUID());
				this.generation++;
				await this.api.storage.local.set({ [KEY]: credential });
				await this.api.storage.session.remove(PENDING);
				this.polling = null;
				return credential;
			}
			failures = 0;
			switch (body.error) {
				case "authorization_pending":
					continue;
				case "slow_down":
					pending = { ...pending, intervalMs: pending.intervalMs + 5000 };
					await this.api.storage.session.set({ [PENDING]: pending });
					continue;
				case "access_denied":
					await this.cancelDeviceFlow();
					throw new AuthError("denied", "Sign-in was refused.");
				case "expired_token":
					await this.cancelDeviceFlow();
					throw new AuthError("expired", "The code expired. Sign in again.");
				default:
					if (status === 429 || status >= 500) {
						failures = 1;
						continue;
					}
					await this.cancelDeviceFlow();
					throw new AuthError("failed", "Sign-in failed. Try again.");
			}
		}
	}

	async cancelDeviceFlow() {
		this.polling?.abort();
		this.polling = null;
		await this.api.storage.session.remove(PENDING);
	}

	/**
	 * A token to send to Cerea: refreshed past 70% of its life, or when `newerThan` is the one
	 * held (Cerea refused it). Null when signed out.
	 *
	 * @param {{ newerThan?: string }} [options]
	 * @returns {Promise<Credential | null>}
	 */
	async token({ newerThan } = {}) {
		const credential = await this.credential();
		if (!credential) return null;
		const refused = newerThan !== undefined && credential.accessToken === newerThan;
		if (!refused && this.now() < this.refreshAt(credential)) return credential;
		try {
			return await this.refresh();
		} catch (error) {
			if (error instanceof AuthError && error.code === "signed_out") return null;
			if (!refused && this.now() < credential.expiresAt) return credential;
			throw error;
		}
	}

	/** @param {Credential} credential */
	refreshAt(credential) {
		return credential.issuedAt + (credential.expiresAt - credential.issuedAt) * REFRESH_AT;
	}

	/**
	 * One refresh at a time: a provider that rotates refresh tokens revokes the old one, so two
	 * would sign the user out. The new pair is stored in one write before it is used.
	 *
	 * @returns {Promise<Credential>}
	 */
	refresh() {
		this.refreshing ??= this.#refresh().finally(() => {
			this.refreshing = null;
		});
		return this.refreshing;
	}

	async #refresh() {
		const generation = this.generation;
		const credential = await this.credential();
		if (!credential) throw new AuthError("signed_out", "Signed out.");
		const { status, body } = await this.#form(credential.tokenEndpoint, {
			grant_type: "refresh_token",
			refresh_token: credential.refreshToken,
			client_id: credential.clientId,
		});
		if (generation !== this.generation) throw new AuthError("signed_out", "Signed out.");
		if (status === 200 && body.access_token) {
			const next = this.#credential(
				credential,
				{ ...body, refresh_token: body.refresh_token || credential.refreshToken },
				credential.machineId
			);
			await this.api.storage.local.set({ [KEY]: next });
			return next;
		}
		if (body.error === "invalid_grant") {
			await this.api.storage.local.remove(KEY);
			throw new AuthError("signed_out", "Your sign-in ended. Sign in again.");
		}
		throw new AuthError("unreachable", "Could not reach the sign-in service.");
	}

	/** Forgets the tokens and asks the provider to revoke them. */
	async signOut() {
		this.generation++;
		await this.cancelDeviceFlow();
		const credential = await this.credential();
		await this.api.storage.local.remove(KEY);
		if (credential?.revocationEndpoint) {
			await this.#form(credential.revocationEndpoint, {
				token: credential.refreshToken,
				token_type_hint: "refresh_token",
				client_id: credential.clientId,
			}).catch(() => {});
		}
	}

	/**
	 * @param {{ issuer: string, clientId: string, tokenEndpoint: string, revocationEndpoint?: string }} from
	 * @param {any} body a token response
	 * @param {string} machineId
	 * @returns {Credential}
	 */
	#credential(from, body, machineId) {
		const issuedAt = this.now();
		return {
			issuer: from.issuer,
			clientId: from.clientId,
			tokenEndpoint: from.tokenEndpoint,
			revocationEndpoint: from.revocationEndpoint,
			accessToken: body.access_token,
			refreshToken: body.refresh_token,
			issuedAt,
			expiresAt: issuedAt + (Number(body.expires_in) || 300) * 1000,
			machineId,
		};
	}

	/** @param {string} url @param {Record<string, string>} fields */
	async #form(url, fields) {
		const response = await this.fetch(url, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body: new URLSearchParams(fields).toString(),
			credentials: "omit",
		});
		const body = await response.json().catch(() => ({}));
		return { status: response.status, body: /** @type {any} */ (body) };
	}
}
