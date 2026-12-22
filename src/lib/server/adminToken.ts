import type { Session } from "#lib/types/Session.ts";
import { logger } from "./logger";
import { v4 } from "uuid";
import JSON5 from "json5";
import { appConfig } from "#lib/server/appConfig.ts";

/** Same test as `loginEnabled` in auth.ts, without importing it (auth.ts imports this module). */
function openIdConfigured(): boolean {
	if (appConfig.OPENID_CLIENT_ID) return true;
	try {
		const parsed = JSON5.parse(appConfig.OPENID_CONFIG || "{}");
		return !!parsed?.CLIENT_ID;
	} catch {
		// An unparseable OPENID_CONFIG: fail closed, treat OpenID as configured.
		return true;
	}
}

class AdminTokenManager {
	private token = appConfig.ADMIN_TOKEN || v4();
	// contains all session ids that are currently admin sessions
	private adminSessions: Array<Session["sessionId"]> = [];

	public get enabled() {
		// Off whenever OpenID is configured, whatever the flag says.
		return appConfig.ADMIN_CLI_LOGIN && !openIdConfigured();
	}
	public isAdmin(sessionId: Session["sessionId"]) {
		if (!this.enabled) return false;
		return this.adminSessions.includes(sessionId);
	}

	public checkToken(token: string, sessionId: Session["sessionId"]) {
		if (!this.enabled) return false;
		if (token === this.token) {
			logger.info(`[ADMIN] Token validated`);
			this.adminSessions.push(sessionId);
			this.token = appConfig.ADMIN_TOKEN || v4();
			return true;
		}

		return false;
	}

	public removeSession(sessionId: Session["sessionId"]) {
		this.adminSessions = this.adminSessions.filter((id) => id !== sessionId);
	}

	public displayToken() {
		// if admin token is set, don't display it
		if (!this.enabled || appConfig.ADMIN_TOKEN) return;

		let port = process.env.PORT
			? parseInt(process.env.PORT)
			: process.argv.includes("--port")
				? parseInt(process.argv[process.argv.indexOf("--port") + 1])
				: undefined;

		if (!port) {
			const mode = process.argv.find((arg) => arg === "preview" || arg === "dev");
			if (mode === "preview") {
				port = 4173;
			} else if (mode === "dev") {
				port = 5173;
			} else {
				port = 3000;
			}
		}

		const url = (appConfig.PUBLIC_ORIGIN || `http://localhost:${port}`) + "?token=";
		logger.info(`[ADMIN] You can login with ${url + this.token}`);
	}
}

export const adminTokenManager = new AdminTokenManager();
