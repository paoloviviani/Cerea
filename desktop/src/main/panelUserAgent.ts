/**
 * The user agent the browser panel's pages see. Electron's default names the framework
 * (`Electron/x.y.z`) next to the app (`cerea-desktop/x.y.z`) and the engine (`Chrome/x.y.z`). Some
 * sites turn away anything with an `Electron/` token, a framework most users never hear of, so the
 * panel drops that one token. Nothing else changes: the app still names itself, the Chrome version,
 * platform, client hints and every navigator property stay what the engine reports. This is not
 * evasion and must not grow into it (see docs/dev/desktop-app.md).
 */

/** `ua` without its `Electron/<version>` token and the space before it; every other byte kept. */
export function withoutElectronToken(ua: string): string {
	return ua.replace(/\s+Electron\/\d+(?:\.\d+)*(?=\s|$)/g, "");
}
