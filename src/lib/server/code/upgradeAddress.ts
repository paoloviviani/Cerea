/**
 * The address of a WebSocket upgrade request, or null when it cannot be read as one (`//`): an
 * `upgrade` listener must not throw. No imports, so that `vite.config.ts` can use it too.
 */
export function upgradeAddress(raw: string | undefined): URL | null {
	try {
		return new URL(raw ?? "/", "http://internal");
	} catch {
		return null;
	}
}
