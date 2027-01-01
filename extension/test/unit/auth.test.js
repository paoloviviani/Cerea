import assert from "node:assert/strict";
import { test } from "node:test";
import { Auth, requestScopes } from "../../sw/auth.js";
import { fakeChrome } from "./fake-chrome.js";

const ISSUER = "https://id.example.org";
const discovery = {
	token_endpoint: `${ISSUER}/token`,
	device_authorization_endpoint: `${ISSUER}/device`,
	revocation_endpoint: `${ISSUER}/revoke`,
};
const reply = (status, body) => new Response(JSON.stringify(body), { status });

/** An Auth over a scripted token endpoint; `answers` are consumed in order. */
function setup(answers = []) {
	const api = fakeChrome();
	const calls = [];
	const slept = [];
	let time = 1_000_000;
	const auth = new Auth({
		api,
		now: () => time,
		sleep: async (ms) => {
			slept.push(ms);
			time += ms;
		},
		fetch: async (url, init) => {
			calls.push([url, Object.fromEntries(new URLSearchParams(init?.body))]);
			const next = answers.shift() ?? reply(200, {});
			return typeof next === "function" ? next() : next;
		},
	});
	return { auth, api, calls, slept, later: (ms) => (time += ms) };
}

const granted = (n, extra = {}) =>
	reply(200, { access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 1000, ...extra });
const code = reply(200, {
	device_code: "d",
	user_code: "AB-CD",
	verification_uri: `${ISSUER}/verify`,
	verification_uri_complete: `${ISSUER}/verify?c=AB-CD`,
	expires_in: 600,
	interval: 2,
});

test("scopes are limited to those the provider lists", () => {
	assert.equal(
		requestScopes("openid groups offline_access", ["offline_access"]),
		"openid offline_access"
	);
	assert.equal(requestScopes("openid groups", undefined), "openid groups");
});

test("device flow: pending, slow_down, then tokens with a new machine id", async () => {
	const { auth, slept, calls } = setup([
		code.clone(),
		reply(400, { error: "authorization_pending" }),
		reply(400, { error: "slow_down" }),
		reply(503, {}),
		granted(1),
	]);
	const pending = await auth.startDeviceFlow({ issuer: ISSUER, clientId: "c", discovery });
	assert.equal(pending.verificationUri, `${ISSUER}/verify?c=AB-CD`);
	const credential = await auth.pollDeviceFlow();
	assert.equal(credential.accessToken, "a1");
	assert.match(credential.machineId, /^[0-9a-f-]{36}$/);
	assert.deepEqual(slept, [2000, 2000, 7000, 14000]);
	assert.equal(calls.at(-1)[1].grant_type, "urn:ietf:params:oauth:grant-type:device_code");
	assert.equal(await auth.pending(), null);
});

test("device flow: refused, expired, no refresh token, no endpoint", async () => {
	for (const [answer, errorCode] of [
		[reply(400, { error: "access_denied" }), "denied"],
		[reply(400, { error: "expired_token" }), "expired"],
		[reply(200, { access_token: "a" }), "no_refresh"],
		[reply(400, { error: "invalid_client" }), "failed"],
	]) {
		const { auth } = setup([code.clone(), answer]);
		await auth.startDeviceFlow({ issuer: ISSUER, clientId: "c", discovery });
		await assert.rejects(auth.pollDeviceFlow(), { code: errorCode });
		assert.equal(await auth.pending(), null);
		assert.equal(await auth.credential(), null);
	}
	const { auth } = setup();
	await assert.rejects(
		auth.startDeviceFlow({ issuer: ISSUER, clientId: "c", discovery: { token_endpoint: "x" } }),
		{ code: "no_device_flow" }
	);
});

test("discovery refuses endpoints without TLS", async () => {
	const { auth } = setup([reply(200, { ...discovery, token_endpoint: "http://id.example.org/t" })]);
	await assert.rejects(auth.discover(ISSUER), { code: "insecure" });
});

async function signedIn(answers) {
	const made = setup([code.clone(), granted(1), ...answers]);
	await made.auth.startDeviceFlow({ issuer: ISSUER, clientId: "c", discovery });
	await made.auth.pollDeviceFlow();
	return made;
}

test("refresh at 70% of the lifetime, once at a time, rotation stored", async () => {
	const { auth, later, calls } = await signedIn([granted(2)]);
	later(699_000);
	assert.equal((await auth.token()).accessToken, "a1");
	later(2_000);
	const [a, b] = await Promise.all([auth.token(), auth.token()]);
	assert.equal(a.accessToken, "a2");
	assert.equal(b.accessToken, "a2");
	assert.equal((await auth.credential()).refreshToken, "r2");
	assert.equal(calls.filter(([, f]) => f.grant_type === "refresh_token").length, 1);
});

test("a refused token is replaced; one already newer is used as it is", async () => {
	const { auth, calls } = await signedIn([granted(2, { refresh_token: undefined })]);
	const before = calls.length;
	assert.equal((await auth.token({ newerThan: "older" })).accessToken, "a1");
	assert.equal(calls.length, before);
	const next = await auth.token({ newerThan: "a1" });
	assert.equal(next.accessToken, "a2");
	assert.equal(next.refreshToken, "r1", "a provider that does not rotate keeps the old one");
});

test("invalid_grant signs out; an unreachable provider keeps a token that still works", async () => {
	const made = await signedIn([reply(400, { error: "invalid_grant" })]);
	made.later(800_000);
	assert.equal(await made.auth.token(), null);
	assert.equal(await made.auth.credential(), null);

	const other = await signedIn([reply(500, {}), reply(500, {})]);
	other.later(800_000);
	assert.equal((await other.auth.token()).accessToken, "a1");
	other.later(300_000);
	await assert.rejects(other.auth.token(), { code: "unreachable" });
	assert.ok(await other.auth.credential());
});

test("signing out forgets the tokens, revokes, and wins over a refresh in flight", async () => {
	let release;
	const { auth, later, calls } = await signedIn([
		() => new Promise((resolve) => (release = () => resolve(granted(2)))),
	]);
	later(800_000);
	const refreshing = auth.refresh();
	await new Promise((resolve) => setTimeout(resolve, 5));
	await auth.signOut();
	release();
	await assert.rejects(refreshing, { code: "signed_out" });
	assert.equal(await auth.credential(), null);
	assert.deepEqual(calls.at(-1), [
		`${ISSUER}/revoke`,
		{ token: "r1", token_type_hint: "refresh_token", client_id: "c" },
	]);
});

const jwt = (sub) => `h.${Buffer.from(JSON.stringify({ sub }), "utf8").toString("base64url")}.s`;

/** One device-flow sign-in on `auth`'s scripted provider. */
async function signIn(auth, answers, accessToken, { base = "https://c.example", issuer = ISSUER }) {
	answers.push(code.clone(), granted(1, { access_token: accessToken }));
	await auth.startDeviceFlow({ issuer, clientId: "c", discovery, base });
	const credential = await auth.pollDeviceFlow();
	await auth.signOut();
	return credential.machineId;
}

test("a machine id is kept for the same user, Cerea and issuer, and for nothing else", async () => {
	const answers = [];
	const { auth, api } = setup(answers);
	const sign = (token, where = {}) => {
		answers.length = 0;
		return signIn(auth, answers, token, where);
	};
	const first = await sign(jwt("ada é"));
	assert.equal(await sign(jwt("ada é")), first);
	const others = [
		await sign(jwt("bob")),
		await sign(jwt("ada é"), { base: "https://other.example" }),
		await sign(jwt("ada é"), { issuer: "https://id2.example.org" }),
		await sign("opaque-token"),
		await sign("opaque-token"),
		await sign(jwt(7)),
	];
	assert.equal(new Set([first, ...others]).size, others.length + 1);
	assert.equal(await sign(jwt("ada é")), first, "another user in between changes nothing");
	const stored = JSON.stringify([...api.storage.local.data]);
	assert.ok(!stored.includes(jwt("ada é")) && !stored.includes("r1"), "no token kept");
});

test("a refused machine id is forgotten; a reused one is replaced within the sign-in", async () => {
	const answers = [];
	const { auth } = setup(answers);
	const where = { base: "https://c.example" };
	const first = await signIn(auth, answers, jwt("ada"), where);

	// Signed in again with the old id, which Cerea then refuses.
	answers.length = 0;
	answers.push(code.clone(), granted(1, { access_token: jwt("ada") }));
	await auth.startDeviceFlow({ issuer: ISSUER, clientId: "c", discovery, ...where });
	assert.equal((await auth.pollDeviceFlow()).machineId, first);
	assert.equal(await auth.replaceRefusedMachine(), true);
	const second = (await auth.credential()).machineId;
	assert.notEqual(second, first);
	// The new one refused as well: signed out by the caller, and not offered again.
	assert.equal(await auth.replaceRefusedMachine(), false);
	await auth.signOut();
	answers.length = 0;
	const third = await signIn(auth, answers, jwt("ada"), where);
	assert.ok(third !== first && third !== second);
});

test("a reused id that Cerea accepted is not replaced when it is removed later", async () => {
	const answers = [];
	const { auth } = setup(answers);
	const where = { base: "https://c.example" };
	await signIn(auth, answers, jwt("ada"), where);
	answers.length = 0;
	answers.push(code.clone(), granted(1, { access_token: jwt("ada") }), granted(2));
	await auth.startDeviceFlow({ issuer: ISSUER, clientId: "c", discovery, ...where });
	const { machineId, reusedMachine } = await auth.pollDeviceFlow();
	assert.equal(reusedMachine, true);
	await auth.acceptedMachine();
	await auth.refresh();
	assert.equal((await auth.credential()).machineId, machineId, "a refresh keeps the id");
	assert.equal(await auth.replaceRefusedMachine(), false);
});

test("an accepted machine and a refresh do not overwrite each other", async () => {
	const { auth, api, later } = await signedIn([granted(2)]);
	await api.storage.local.set({
		auth: { ...(await auth.credential()), reusedMachine: true },
	});
	// The first write of the credential is held, between its read and its write.
	const set = api.storage.local.set;
	let release;
	const held = new Promise((resolve) => (release = resolve));
	let first = true;
	api.storage.local.set = async (values) => {
		if (first) {
			first = false;
			await held;
		}
		await set(values);
	};
	later(800_000);
	const accepted = auth.acceptedMachine();
	const refreshed = auth.refresh();
	// Everything that can run without the held write runs now.
	await new Promise((resolve) => setImmediate(resolve));
	release();
	await Promise.all([accepted, refreshed]);
	const credential = await auth.credential();
	assert.equal(credential.refreshToken, "r2", "the rotated token is kept");
	assert.equal(credential.reusedMachine, undefined);
});

const ID_ACCESS = "https://id.example.org/*";

test("without access to the provider no refresh is sent, and the credential stays", async () => {
	const { auth, api, later, calls } = await signedIn([granted(2)]);
	api.permissions.take(ID_ACCESS);
	const before = calls.length;
	const held = await auth.credential();
	later(800_000);
	assert.equal((await auth.token()).accessToken, "a1", "still valid, so still used");
	await assert.rejects(auth.token({ newerThan: "a1" }), { code: "no_access" });
	later(300_000);
	await assert.rejects(auth.token(), { code: "no_access" });
	assert.equal(calls.length, before);
	assert.deepEqual(await auth.credential(), held);

	api.permissions.give(ID_ACCESS);
	assert.equal((await auth.token()).accessToken, "a2");
	assert.equal(calls.length, before + 1);
	assert.equal(calls.at(-1)[1].refresh_token, "r1");
});

test("device flow: without access the poll waits and sends nothing", async () => {
	const answers = [code.clone(), granted(1)];
	const { auth, api, calls, slept } = setup(answers);
	await auth.startDeviceFlow({ issuer: ISSUER, clientId: "c", discovery });
	api.permissions.take(ID_ACCESS);
	const sleep = auth.sleep;
	auth.sleep = async (ms) => {
		await sleep(ms);
		assert.equal(calls.length, 1, "nothing sent while access is missing");
		if (slept.length === 3) api.permissions.give(ID_ACCESS);
	};
	assert.equal((await auth.pollDeviceFlow()).accessToken, "a1");
	assert.deepEqual(slept, [2000, 4000, 8000]);
	assert.equal(calls.length, 2);
});
