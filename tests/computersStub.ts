import type { Page } from "playwright/test";

/** A computer's row as a spec writes it: only what its screens need to differ. */
export interface DeviceStub {
	id: string;
	name: string;
	status?: string;
	online?: boolean;
	machineId?: string;
	backends?: unknown[];
	machine?: { capabilities?: Record<string, boolean> };
	policy?: { permission?: { max?: Record<string, string> } } & Record<string, unknown>;
	credentialState?: string;
	agentVersion?: string;
	createdAt?: Date | string;
	lastSeenAt?: Date | string;
	[more: string]: unknown;
}

const iso = (at: Date | string | undefined) => new Date(at ?? "2026-01-01T00:00:00Z").toISOString();

/** The row as `GET /api/v3/computers?include=agents` lists it. */
function computer(row: DeviceStub) {
	const { permission, workspaceRoots, ...policy } = row.policy ?? {};
	return {
		id: row.id,
		name: row.name,
		machineId: row.machineId ?? row.id,
		kind: "computer",
		pending: row.status === "pending",
		enrollAgain: null,
		online: row.online !== false,
		lastSeenAt: row.lastSeenAt ? iso(row.lastSeenAt) : null,
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.createdAt),
		...(row.agentVersion
			? { galopin: { version: row.agentVersion, upgrade: { available: false } } }
			: {}),
		agents: {
			used: true,
			neverReview: false,
			detail: {
				machineId: row.machineId ?? row.id,
				engines: row.backends ?? [],
				capabilities: row.machine?.capabilities ?? {},
				policy: { ownModelsPaired: false, ...policy, permissionCeiling: permission?.max ?? {} },
				credential: row.credentialState ?? "ok",
				web: {
					workspaceRoots: workspaceRoots ?? [],
					agentRunMode: row.agentRunMode,
					agentContainer: row.agentContainer,
					agentUpgrade: row.agentUpgrade,
					upgradedVersion: row.upgradedVersion,
				},
			},
		},
	};
}

/**
 * The server's event stream knows nothing of computers and lists stubbed in the page, so it says
 * nothing when a spec changes them. Ending it at once leaves the page to its polls.
 */
export async function noEventStream(page: Page) {
	await page.route("**/api/v3/events", (route) =>
		route.fulfill({ contentType: "text/event-stream", body: "" })
	);
}

/** Answers the panel's list of computers. */
export async function routeComputers(page: Page, rows: DeviceStub[] | (() => DeviceStub[])) {
	await noEventStream(page);
	await page.route("**/api/v3/computers?*", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				items: (typeof rows === "function" ? rows() : rows).map(computer),
				nextCursor: null,
			}),
		})
	);
}
