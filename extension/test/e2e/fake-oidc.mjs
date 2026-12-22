// A stand-in identity provider for the end-to-end test: discovery, the device flow, rotating
// refresh tokens and revocation.
import http from "node:http";
import { randomUUID } from "node:crypto";

const readForm = (req) =>
	new Promise((resolve) => {
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(body))));
	});

export async function startOidc({ expiresIn = 3600 } = {}) {
	const state = {
		devices: new Map(), // device_code -> { userCode, approved }
		refresh: new Set(),
		revoked: [],
		issued: [],
		slowDownOnce: true,
	};
	let base = "";
	const issue = () => {
		const token = `access-${randomUUID()}`;
		const refresh = `refresh-${randomUUID()}`;
		state.refresh.add(refresh);
		state.issued.push(token);
		return { access_token: token, refresh_token: refresh, expires_in: expiresIn };
	};
	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, base);
		const json = (status, body) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (url.pathname === "/.well-known/openid-configuration") {
			return json(200, {
				issuer: base,
				token_endpoint: `${base}/token`,
				device_authorization_endpoint: `${base}/device_authorization`,
				revocation_endpoint: `${base}/revoke`,
				scopes_supported: ["openid", "profile", "email", "offline_access"],
			});
		}
		if (url.pathname === "/device_authorization") {
			const form = await readForm(req);
			state.lastScope = form.scope;
			state.lastClientId = form.client_id;
			const deviceCode = randomUUID();
			const userCode = "WDJB-MJHT";
			state.devices.set(deviceCode, { userCode, approved: false });
			return json(200, {
				device_code: deviceCode,
				user_code: userCode,
				verification_uri: `${base}/device`,
				verification_uri_complete: `${base}/device?user_code=${userCode}`,
				expires_in: 300,
				interval: 1,
			});
		}
		if (url.pathname === "/device") {
			res.writeHead(200, { "content-type": "text/html" });
			return res.end(
				`<!doctype html><title>Approve</title><h1>Approve this browser?</h1><p>${url.searchParams.get("user_code")}</p><form method="post" action="/approve"><button>Approve</button></form>`
			);
		}
		if (url.pathname === "/approve") {
			for (const d of state.devices.values()) d.approved = true;
			res.writeHead(200, { "content-type": "text/html" });
			return res.end("<!doctype html><title>Done</title>Approved");
		}
		if (url.pathname === "/token") {
			const form = await readForm(req);
			if (form.grant_type === "refresh_token") {
				if (!state.refresh.delete(form.refresh_token)) return json(400, { error: "invalid_grant" });
				return json(200, issue());
			}
			const device = state.devices.get(form.device_code);
			if (!device) return json(400, { error: "expired_token" });
			if (state.slowDownOnce) {
				state.slowDownOnce = false;
				return json(400, { error: "slow_down" });
			}
			if (!device.approved) return json(400, { error: "authorization_pending" });
			state.devices.delete(form.device_code);
			return json(200, issue());
		}
		if (url.pathname === "/revoke") {
			const form = await readForm(req);
			state.revoked.push(form.token);
			state.refresh.delete(form.token);
			return json(200, {});
		}
		res.statusCode = 404;
		res.end();
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${server.address().port}`;
	return { issuer: base, state, close: () => server.close() };
}
