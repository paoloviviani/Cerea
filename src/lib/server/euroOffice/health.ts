import { euroOfficeConfig } from "./config";
import { logger } from "$lib/server/logger";

/**
 * Whether the connected server answers, and which version it is. Cached for a few seconds so a
 * page full of files does not probe on every open, and so an admin looking at the Services page
 * and a user opening a file share one answer. The server's own `/healthcheck` says it is up. The
 * version comes from the server's start page (`/index.html`: "Version: 9.3.8. Build: 37"), which the
 * stock server answers on its internal address, or from `/hosting/discovery`, which lists the
 * editors' addresses (`/9.3.8-12/web-apps/`) where the server has that turned on. Unknown is fine.
 */
export interface EuroOfficeHealth {
	reachable: boolean;
	version?: string;
}

const OK_TTL_MS = 30_000;
const DOWN_TTL_MS = 5_000;
// Said once a minute at most, so an outage is one line an administrator finds, not a flood.
const LOG_EVERY_MS = 60_000;

let cached: { at: number; key: string; value: EuroOfficeHealth } | undefined;
let lastLogged = 0;

export function resetEuroOfficeHealth(): void {
	cached = undefined;
	lastLogged = 0;
	refreshing = undefined;
}

export function versionFromDiscovery(xml: string): string | undefined {
	const match = /\/(\d+\.\d+\.\d+)(?:-[\w.]+)?\/web-apps\//.exec(xml);
	return match?.[1];
}

export function versionFromIndex(html: string): string | undefined {
	return /Version:\s*(\d+\.\d+\.\d+)/.exec(html.slice(0, 200_000))?.[1];
}

async function get(url: string): Promise<Response> {
	return fetch(url, { redirect: "error", signal: AbortSignal.timeout(4000) });
}

/**
 * The last answer, without asking: for the page's own settings, which must never wait on the server.
 * `undefined` before the first probe (or after the address changed). Stale answers are refreshed in
 * the background by `editorLooksUp`.
 */
export function peekEuroOfficeHealth(): EuroOfficeHealth | undefined {
	const cfg = euroOfficeConfig();
	return cfg && cached && cached.key === cfg.internalUrl ? cached.value : undefined;
}

let refreshing: Promise<unknown> | undefined;

/**
 * Whether files should be offered the editor: configured, and not known to be down. Never waits
 * on the server: an unknown or stale state starts a probe in the background and answers with what
 * is known (up while unknown, so the first open is the one that finds out). While the server is
 * down, pages show the ordinary preview at once instead of trying the editor on every file.
 */
export function editorLooksUp(now = Date.now()): boolean {
	const cfg = euroOfficeConfig();
	if (!cfg) return false;
	const known = peekEuroOfficeHealth();
	const fresh = cached && now - cached.at < (known?.reachable ? OK_TTL_MS : DOWN_TTL_MS);
	if (!fresh && !refreshing) {
		refreshing = euroOfficeHealth(now)
			.catch(() => undefined)
			.finally(() => {
				refreshing = undefined;
			});
	}
	return known ? known.reachable : true;
}

export async function euroOfficeHealth(now = Date.now()): Promise<EuroOfficeHealth | null> {
	const cfg = euroOfficeConfig();
	if (!cfg) return null;
	const key = cfg.internalUrl;
	if (cached && cached.key === key) {
		const ttl = cached.value.reachable ? OK_TTL_MS : DOWN_TTL_MS;
		if (now - cached.at < ttl) return cached.value;
	}
	let value: EuroOfficeHealth;
	try {
		const res = await get(`${cfg.internalUrl}/healthcheck`);
		const up = res.ok && (await res.text()).trim() === "true";
		value = { reachable: up };
		if (up) {
			const discovery = await get(`${cfg.internalUrl}/hosting/discovery`).catch(() => null);
			let version = discovery?.ok ? versionFromDiscovery(await discovery.text()) : undefined;
			if (!version) {
				const index = await get(`${cfg.internalUrl}/index.html`).catch(() => null);
				if (index?.ok) version = versionFromIndex(await index.text());
			}
			if (version) value.version = version;
		}
	} catch (err) {
		value = { reachable: false };
		if (now - lastLogged >= LOG_EVERY_MS) {
			lastLogged = now;
			logger.warn(
				{ reason: (err as Error)?.message },
				"[euro-office] the Office editor server does not answer: files open as previews until it does"
			);
		}
	}
	if (!value.reachable && now - lastLogged >= LOG_EVERY_MS) {
		lastLogged = now;
		logger.warn(
			{},
			"[euro-office] the Office editor server is not healthy: files open as previews until it is"
		);
	}
	cached = { at: now, key, value };
	return value;
}
