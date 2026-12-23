/** The `sessionId` of a request made with an app's token: it never names a session row. */
export const APP_SESSION_PREFIX = "app:";

export const appSessionId = (id: { toString(): string }): string =>
	`${APP_SESSION_PREFIX}${id.toString()}`;

export const isAppSessionId = (sessionId: string): boolean =>
	sessionId.startsWith(APP_SESSION_PREFIX);
