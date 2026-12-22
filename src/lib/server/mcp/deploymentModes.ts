/**
 * How the deployment offers its own connectors, and each person's own
 * switches (ADR 0104).
 *
 * The deployment's connectors are the `.env` servers (`MCP_SERVERS`) and the
 * ones an administrator adds (`scope: "deployment"`). Each has a policy:
 *
 * - mode `on` (the default, so a row is only ever stored for something else):
 *   on for everyone, and a person may switch it off in Resources;
 * - mode `locked`: on for everyone, and nobody may switch it off;
 * - mode `off`: offered to nobody;
 * - `alwaysLoaded`: its tools are loaded from the start of every turn instead
 *   of being a line the assistant loads when it needs them.
 *
 * A person's switches live in `connectorSwitches`, one row each: the
 * connectors they turned off that are on by default (the deployment's in mode
 * `on`, and their own), and the ones they turned on that are off by default
 * (the servers on their machines).
 *
 * The browser decides nothing. It used to send what it had selected, and its
 * stored selection could be weeks stale; now it sends nothing and every path
 * that builds a turn asks the server (`turnConnectors.ts`).
 *
 * Read from Mongo on each use, not cached, so a change takes effect on the
 * next turn without a restart or an invalidation to forget.
 */

import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { isFilesConnectorId, isPlaywrightConnectorId, parseLocalConnectorId } from "./localUrl";
import type { ConnectorMode } from "#lib/types/McpConnector.ts";
import { CONNECTOR_MODES } from "#lib/types/McpConnector.ts";
import type { McpServerConfig } from "./httpClient";
import { getMcpServers } from "./registry";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { findOwnedRow, writeOwnedRow } from "#lib/server/identity/ownedRow.ts";

export interface ConnectorPolicy {
	mode: ConnectorMode;
	alwaysLoaded: boolean;
	/** MCP Apps (#44): whether the `ui://` pages of this connector may be shown. */
	appsAllowed: boolean;
}

export const DEFAULT_POLICY: ConnectorPolicy = {
	mode: "on",
	alwaysLoaded: false,
	appsAllowed: true,
};

export const baseKey = (name: string) => `base:${name}`;
export const connectorKey = (id: string) => `connector:${id}`;
export const isLocalKey = (key: string) => key.startsWith("local:");

/**
 * Whether a connector is on until the user turns it off: every connector, except the servers on
 * their machines, which are opt-in; the built-in `cerea-files` (ADR 0138) is the exception to the
 * exception, and so is the managed Playwright browser (ADR 0144), as `browse` was. Its switch is kept in `off`, like any default-on connector.
 *
 * Those two start off on a computer that paired itself at its first hello (`pairedVia: "hello"`,
 * `helloPaired`): nobody looked at that computer, so its shared folders and browser reach no chat
 * until the user turns them on.
 */
export const isDefaultOn = (key: string, helloPaired?: ReadonlySet<string>) => {
	if (!isLocalKey(key)) return true;
	if (!isFilesConnectorId(key) && !isPlaywrightConnectorId(key)) return false;
	const deviceId = parseLocalConnectorId(key)?.deviceId;
	return !(deviceId && helloPaired?.has(deviceId));
};

export function isConnectorMode(value: unknown): value is ConnectorMode {
	return typeof value === "string" && (CONNECTOR_MODES as readonly string[]).includes(value);
}

/** Every stored policy, by key. A key that is not here is `on`, not always loaded. */
export async function loadPolicies(): Promise<Map<string, ConnectorPolicy>> {
	try {
		const rows = await collections.connectorModes.find({}).toArray();
		return new Map(
			rows
				.filter((r) => isConnectorMode(r.mode))
				.map((r) => [
					r.key,
					{
						mode: r.mode,
						alwaysLoaded: r.alwaysLoaded === true,
						appsAllowed: r.appsAllowed !== false,
					},
				])
		);
	} catch (err) {
		// Fails closed: an unreadable policy must never read as "On" for a connector set Off.
		// Callers that build a turn offer no deployment connector at all that turn.
		logger.warn({ err: String(err) }, "connector_modes_unreadable");
		throw err;
	}
}

export function policyIn(policies: Map<string, ConnectorPolicy>, key: string): ConnectorPolicy {
	return policies.get(key) ?? DEFAULT_POLICY;
}

/**
 * Change a connector's mode, its always-loaded flag and/or its apps switch. Only the fields
 * that change are written, in one update, so two administrators changing different fields
 * never undo each other; a row left at the defaults is removed afterwards.
 */
export async function setPolicy(
	key: string,
	change: { mode?: ConnectorMode; alwaysLoaded?: boolean; appsAllowed?: boolean }
): Promise<ConnectorPolicy> {
	const set: Record<string, unknown> = { updatedAt: new Date() };
	if (change.mode !== undefined) set.mode = change.mode;
	if (change.alwaysLoaded !== undefined) set.alwaysLoaded = change.alwaysLoaded;
	if (change.appsAllowed !== undefined) set.appsAllowed = change.appsAllowed;
	const insert: Record<string, unknown> = { createdAt: new Date() };
	if (change.mode === undefined) insert.mode = DEFAULT_POLICY.mode;
	if (change.alwaysLoaded === undefined) insert.alwaysLoaded = DEFAULT_POLICY.alwaysLoaded;
	if (change.appsAllowed === undefined) insert.appsAllowed = DEFAULT_POLICY.appsAllowed;
	await collections.connectorModes.updateOne(
		{ key },
		{ $set: set, $setOnInsert: insert },
		{ upsert: true }
	);
	// The default is stored as no row.
	await collections.connectorModes.deleteOne({
		key,
		mode: DEFAULT_POLICY.mode,
		alwaysLoaded: DEFAULT_POLICY.alwaysLoaded,
		appsAllowed: DEFAULT_POLICY.appsAllowed,
	});
	return policyIn(await loadPolicies(), key);
}

export async function clearPolicy(key: string): Promise<void> {
	await collections.connectorModes.deleteOne({ key });
}

/** What the catalogue refresh polls: the `.env` servers the deployment offers, read afresh. */
export async function offeredEnvServers(): Promise<McpServerConfig[]> {
	return callableEnvServers(await loadPolicies());
}

/** The `.env` servers that are not switched off by the administrator. */
export function callableEnvServers(policies: Map<string, ConnectorPolicy>): McpServerConfig[] {
	return getMcpServers().filter((s) => policyIn(policies, baseKey(s.name)).mode !== "off");
}

// --- a person's own switches ---------------------------------------------------------------

export interface Switches {
	off: Set<string>;
	on: Set<string>;
	/** Ids of this person's computers that paired themselves at their first hello (`pairedVia: "hello"`). */
	helloPaired?: Set<string>;
	/** The person's switches could not be read: everything they could switch is off this turn. */
	unreadable?: boolean;
}

/** The ids of this person's computers that paired themselves at their first hello. */
async function helloPairedDeviceIds(userId: ObjectId): Promise<Set<string>> {
	const rows = await collections.codeDevices
		.find(
			{ userId: await ownerFilterValue(userId), pairedVia: "hello" },
			{ projection: { _id: 1 } }
		)
		.toArray();
	return new Set(rows.map((r) => r._id.toString()));
}

export async function loadSwitches(userId: ObjectId | undefined): Promise<Switches> {
	if (!userId) return { off: new Set(), on: new Set() };
	try {
		const row = await findOwnedRow(collections.connectorSwitches, userId);
		return {
			off: new Set(row?.off ?? []),
			on: new Set(row?.on ?? []),
			helloPaired: await helloPairedDeviceIds(userId),
		};
	} catch (err) {
		logger.warn({ err: String(err) }, "connector_switches_unreadable");
		return { off: new Set(), on: new Set(), unreadable: true };
	}
}

/**
 * Whether a connector is on for this person: its deployment mode first (`off`
 * never, `locked` always, whatever they did), then their own switch, then the
 * default: on, except for the servers on their machines.
 */
export function isEnabled(
	key: string,
	policy: ConnectorPolicy | undefined,
	switches: Switches
): boolean {
	if (policy?.mode === "off") return false;
	if (policy?.mode === "locked") return true;
	// Unknown switches fail closed: only what nobody can switch off stays on.
	if (switches.unreadable) return false;
	if (!isDefaultOn(key, switches.helloPaired)) return switches.on.has(key);
	return !switches.off.has(key);
}

/** The most switches one person keeps; a sanity bound, far above any real list. */
export const MAX_SWITCHES = 500;

/**
 * Record one switch, in one atomic update. A switch equal to the default is stored as no entry
 * at all. `off` holds a default-on connector turned off; `on` holds a default-off one turned on.
 * Each list is capped at `MAX_SWITCHES` (the API refuses a new switch past it first).
 */
export async function setSwitch(userId: ObjectId, key: string, enabled: boolean): Promise<void> {
	const defaultOn = isDefaultOn(
		key,
		isLocalKey(key) ? await helloPairedDeviceIds(userId) : undefined
	);
	const now = new Date();
	const add = enabled === defaultOn ? undefined : defaultOn ? "off" : "on";
	const remove = add === "off" ? "on" : add === "on" ? "off" : defaultOn ? "off" : "on";
	const list = (field: string) => ({ $ifNull: [`$${field}`, []] });
	await writeOwnedRow(collections.connectorSwitches, userId, {}, (filter, set) =>
		collections.connectorSwitches.updateOne(
			filter,
			[
				{
					$set: {
						userId: set.userId ?? userId,
						createdAt: { $ifNull: ["$createdAt", now] },
						updatedAt: now,
						[remove]: { $setDifference: [list(remove), [key]] },
						...(add
							? {
									[add]: {
										$slice: [
											{
												$concatArrays: [{ $setDifference: [list(add), [key]] }, [key]],
											},
											-MAX_SWITCHES,
										],
									},
								}
							: {}),
					},
				},
			] as never,
			{ upsert: true }
		)
	);
}
