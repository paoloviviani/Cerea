/**
 * Cloud environments (ADR 0130): create, stop, start, rename and delete a user's hosted galopins
 * (up to `SANDBOX_MACHINES_PER_USER` of them), and the
 * three sessionless exchanges the container itself makes (the one-time enrolment, the token, the
 * revocation).
 *
 * What enters the container: a one-time code (10 minutes, one use, bound to this user and this
 * environment), the environment's own credential the code is traded for, and short-lived access
 * tokens Cerea hands out for that credential from the user's background grant. Never an IdP
 * refresh token, a password or a Cerea session cookie.
 */
import { onDeviceRemoved } from "#lib/server/transfer/deviceRemoval.ts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { cloudSettings } from "#lib/server/sandbox/cloudBoot.ts";
import {
	CREATE_MACHINE_TIMEOUT_MS,
	SandboxClient,
	SandboxError,
	type SandboxMachine,
} from "#lib/server/sandbox/client.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { dropMachineConnection, isMachineOnline } from "#lib/server/code/machines.ts";
import { machineClientId, machineIssuer } from "#lib/server/code/machineAuth.ts";
import { deleteCodeDeviceAttachments } from "#lib/server/codeAttachments.ts";
import { disableSchedulesForDevice } from "#lib/server/code/scheduleAgentExecutor.ts";
import {
	GrantBusyError,
	GrantMissingError,
	GrantRefusedError,
	accessTokenFor,
	hasGrant,
} from "#lib/server/schedules/grants.ts";
import type {
	Availability,
	CloudEnvironment,
	EnvironmentView,
} from "#lib/types/CloudEnvironment.ts";
import { CLOUD_ENV_NAME, cloudDefaultName } from "#lib/types/CloudEnvironment.ts";

export type { Availability, EnvironmentView };
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import {
	cloudCereaUrl,
	cloudEnvironmentsEnabled,
	cloudEnvironmentsOffReason,
	cloudEnvironmentsPerUser,
	cloudGatewayUrl,
	machinesDeployed,
} from "./settings";
import { removeCloudMachine } from "./removals";
import { ownerFilterValue, writeOwnerKey, userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { findOwnedRow } from "#lib/server/identity/ownedRow.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

export { CLOUD_ENV_NAME };
const NAME_MAX = 60;
/** The one-time code lives this long. */
export const ENROLMENT_TTL_MS = 10 * 60_000;
const CODE_PREFIX = "cenrol_";
const CREDENTIAL_PREFIX = "cenv_";

/** What the old routes answer in `error.code`; `/api/v3` maps each to a code of its own. */
export type CloudErrorCode =
	| "login_required"
	| "bad_name"
	| "none"
	| "not_available"
	| "not_deployed"
	| "limit"
	| "environment_busy"
	| "delete_pending"
	| "machine_gone"
	| "sign_in_again"
	| "disk_full"
	| "capacity"
	| "not_configured"
	| "runsc_unavailable"
	| "manager_unavailable"
	| "manager_error"
	| "refused";

export class CloudError extends Error {
	constructor(
		readonly status: number,
		readonly code: CloudErrorCode,
		message: string
	) {
		super(message);
		this.name = "CloudError";
	}
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const urlSafe = (bytes: number) => randomBytes(bytes).toString("base64url");

function safeEqual(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

export function newEnrolmentCode(): string {
	return CODE_PREFIX + urlSafe(32);
}

function newCredential(environmentId: ObjectId): { credential: string; hash: string } {
	const secret = urlSafe(32);
	return {
		credential: `${CREDENTIAL_PREFIX}${environmentId.toHexString()}.${secret}`,
		hash: sha256(secret),
	};
}

function manager(): SandboxClient {
	const settings = cloudSettings();
	if (!settings.config)
		throw new CloudError(
			503,
			"manager_unavailable",
			"The cloud environments manager is not configured."
		);
	return new SandboxClient({
		url: settings.config.url,
		token: settings.config.token,
		tlsInsecure: settings.config.tlsInsecure,
	});
}

const owner = (userId: ObjectId) => userId.toHexString();

/** The name a new environment gets when the user gives none: "Cloud environment", "Cloud environment 2", … */
export function defaultName(slot: number): string {
	return cloudDefaultName(slot);
}

/** A user-given name: trimmed, 1 to 60 characters, no control characters. */
export function cleanName(raw: unknown): string {
	// eslint-disable-next-line no-control-regex -- control characters are exactly what a name must not carry
	const name = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "";
	if (!name || name.length > NAME_MAX) {
		throw new CloudError(400, "bad_name", `A name is 1 to ${NAME_MAX} characters.`);
	}
	return name;
}

/** An environment id from a URL: anything that is not an ObjectId is "not yours" like any unknown one. */
function parseId(raw: string): ObjectId {
	if (!/^[0-9a-f]{24}$/.test(raw)) throw new CloudError(404, "none", "No such cloud environment.");
	return new ObjectId(raw);
}

function busyError(
	message = "This environment is still being created. Stop and Delete are available once it is ready."
): CloudError {
	return new CloudError(409, "environment_busy", message);
}

/**
 * The row says a create or a start is in flight, whatever the manager lists meanwhile. Bounded, so
 * one cut short by a restart of Cerea does not hold the environment for good.
 */
const inFlight = (env: CloudEnvironment) =>
	env.status === "creating" &&
	Date.now() - (env.startedAt ?? env.createdAt).getTime() < CREATE_MACHINE_TIMEOUT_MS;

const alreadyStarting = () =>
	busyError("This environment is already starting. Wait until it is ready.");

/** Stop and Delete wait for a creating environment: the manager refuses them too (a second tab or an old page cannot race this). */
async function refuseWhileCreating(userId: ObjectId, id: string): Promise<void> {
	if ((await statusFor(userId, id)).creating) throw busyError();
}

function managerFailure(err: unknown): CloudError {
	if (err instanceof SandboxError) {
		// The operator's to fix (the machines network is not isolated): the user hears the same thing as for a missing runtime.
		if (err.code === "runsc_unavailable" || err.code === "network_not_isolated") {
			return new CloudError(
				503,
				"runsc_unavailable",
				"The server cannot run hosted environments safely right now."
			);
		}
		if (err.code === "quota_exceeded")
			return new CloudError(429, "capacity", "The server has no room for another environment.");
		if (err.code === "quota_user")
			return new CloudError(409, "limit", "You have reached your limit of cloud environments.");
		if (err.code === "machines_disabled")
			return new CloudError(
				403,
				"not_deployed",
				"Hosted environments are not enabled on this server."
			);
		if (err.code === "environment_busy") return busyError();
		if (err.status === 409 && err.code === "busy")
			return busyError("This environment is changing state. Try again in a moment.");
		if (err.code === "disk_full")
			return new CloudError(409, "disk_full", "The environment's disk is over its limit.");
		if (err.status === 0)
			return new CloudError(503, "manager_unavailable", "The sandbox manager did not answer.");
		if (err.status === 503 && err.code === "busy")
			return new CloudError(
				503,
				"manager_unavailable",
				"The server that hosts cloud environments is busy. Try again in a moment."
			);
		if (err.status === 503 && err.code === "starting")
			return new CloudError(
				503,
				"manager_unavailable",
				"The server that hosts cloud environments is still starting. Try again in a moment."
			);
	}
	logger.warn({ err: String(err) }, "cloud environment: the manager failed a call");
	return new CloudError(502, "manager_error", "The sandbox manager could not do that.");
}

async function audit(
	userId: OwnerKey,
	action: string,
	extra: { deviceId?: string; outcome?: string } = {}
) {
	await recordCodeAuditRow(userId, { action, ...extra });
}

// --- availability and status ---------------------------------------------------------

async function managerHealth(): Promise<NonNullable<Availability["manager"]>> {
	try {
		const h = await manager().health();
		const detail = h.machines_detail;
		return {
			reachable: h.status === "ok",
			runscRegistered: detail?.runsc_registered === true,
			ready: detail?.ready === true && detail?.enabled === true,
		};
	} catch {
		return { reachable: false, runscRegistered: false, ready: false };
	}
}

/** How long a polled answer waits for a manager that hangs: as long as for its health. */
const POLL_WAIT_MS = 5_000;

/** `live`: with the manager's view of each environment, one call more. */
export async function availabilityFor(
	userId: ObjectId,
	{ live = false }: { live?: boolean } = {}
): Promise<Availability> {
	const enabled = cloudEnvironmentsEnabled();
	const reason = cloudEnvironmentsOffReason();
	const limit = cloudEnvironmentsPerUser();
	if (!enabled) {
		// Existing environments are still listed (stopped, with the note): their owner can delete them.
		const environments = await listFor(userId, { live: false });
		return {
			enabled: false,
			reason,
			manager: null,
			gatewayAccess: { available: false, reason: null },
			limit,
			used: environments.length,
			environments,
		};
	}
	const [health, grant, environments] = await Promise.all([
		managerHealth(),
		hasGrant(userId),
		listFor(userId, { live, timeoutMs: POLL_WAIT_MS }),
	]);
	const gatewayAccess: Availability["gatewayAccess"] = !cloudGatewayUrl()
		? { available: false, reason: "no_gateway" }
		: grant
			? { available: true, reason: null }
			: { available: false, reason: "sign_in_again" };
	return {
		enabled: true,
		reason: null,
		manager: health,
		gatewayAccess,
		limit,
		used: environments.length,
		environments,
	};
}

function viewOf(
	env: CloudEnvironment,
	device: CodeDevice | null | undefined,
	machine: SandboxMachine | null
): EnvironmentView {
	const off = cloudEnvironmentsOffReason();
	const adminOff = off !== null;
	const online = device ? isMachineOnline(device._id.toHexString()) : false;
	const sinceStart = Date.now() - (env.startedAt ?? env.createdAt).getTime();
	// The manager lists a machine it is still making as stopped (it has no running container yet),
	// and as ended until a new start replaces the container before it: a create or start it has not
	// answered is on its way up, and Start and Delete refuse it too.
	const beingMade = inFlight(env);
	const state: EnvironmentView["state"] = adminOff
		? env.status === "failed"
			? "failed"
			: "stopped"
		: env.status === "failed"
			? "failed"
			: env.status === "stopped" || (machine?.state === "stopped" && !beingMade)
				? "stopped"
				: // Ready only once connected and paired, and once the container that carried the one-time
					// code has been replaced by one that does not (the manager does it within seconds).
					online && device?.status === "paired" && machine?.enrolment_in_env !== true
					? "ready"
					: "starting";
	return {
		id: env._id.toHexString(),
		slot: env.slot ?? null,
		name: env.name,
		state,
		// The same window the manager enforces (C235): a create or start is "creating" until it is
		// ready, but only for as long as the one-time code lives, so a failed one can be deleted.
		// While the manager is still making it, it refuses changes for as long as that takes.
		creating:
			machine?.creating === true ||
			(state === "starting" && (beingMade || sinceStart < ENROLMENT_TTL_MS)),
		note: off,
		// The user's Stop is remembered as the row's status; a machine the manager reports stopped
		// while Cerea last asked for it to run was stopped by the idle timer, unless the manager
		// says its container ended by itself (an older one does not say).
		stopped:
			state !== "stopped"
				? null
				: env.status === "stopped"
					? "user"
					: machine?.state === "stopped" && machine.exited !== true
						? "idle"
						: null,
		deviceId: device ? device._id.toHexString() : null,
		machine: machine
			? {
					state: machine.state,
					diskMb: machine.usage?.disk_mb ?? null,
					limits: {
						memoryMb: machine.limits?.memory_mb ?? null,
						cpus: machine.limits?.cpus ?? null,
						diskMb: machine.limits?.disk_mb ?? null,
					},
					idleStopMinutes: machine.idle_stop_minutes ?? null,
					// What a restart would run (the sandbox host's image), null when the manager does not say.
					restartImage: {
						galopinVersion: machine.image?.configured_version ?? null,
						differsFromRunning:
							machine.image?.configured_id && machine.image.running_id
								? machine.image.configured_id !== machine.image.running_id
								: null,
					},
				}
			: null,
		createdAt: env.createdAt.toISOString(),
		error: env.lastError ?? null,
	};
}

/** All of this user's environments, oldest first, with the manager's live view when asked (one call for the lot). */
export async function listFor(
	userId: ObjectId,
	options: { live?: boolean; timeoutMs?: number } = {}
): Promise<EnvironmentView[]> {
	const envs = await collections.cloudEnvironments
		.find({ userId: await ownerFilterValue(userId) })
		.sort({ createdAt: 1, _id: 1 })
		.toArray();
	if (envs.length === 0) return [];
	const devices = await collections.codeDevices
		.find({
			userId: await ownerFilterValue(userId),
			cloudEnvironmentId: { $in: envs.map((e) => e._id) },
		})
		.toArray();
	let machines = new Map<string, SandboxMachine>();
	if (options.live !== false && cloudEnvironmentsEnabled()) {
		const list = await manager()
			.machines(owner(userId), { timeoutMs: options.timeoutMs })
			.catch(() => [] as SandboxMachine[]);
		machines = new Map(list.map((m) => [m.id, m]));
	}
	return envs.map((env) =>
		viewOf(
			env,
			devices.find((d) => d.cloudEnvironmentId?.equals(env._id)),
			machines.get(env._id.toHexString()) ?? null
		)
	);
}

/** One of this user's environments, or a 404: another user's id and an unknown id look the same. */
export async function statusFor(
	userId: ObjectId,
	id: string,
	options: { live?: boolean; timeoutMs?: number } = {}
): Promise<EnvironmentView> {
	const env = await ownEnvironment(userId, id);
	const device = await collections.codeDevices.findOne({
		userId: await ownerFilterValue(userId),
		cloudEnvironmentId: env._id,
	});
	let machine: SandboxMachine | null = null;
	if (options.live !== false && cloudEnvironmentsEnabled()) {
		machine = await manager()
			.machine(owner(userId), env._id.toHexString(), { timeoutMs: options.timeoutMs })
			.catch(() => null);
	}
	return viewOf(env, device, machine);
}

// --- create, stop, start, rename, delete ---------------------------------------------------------

async function mintEnrolment(): Promise<{ code: string; update: Partial<CloudEnvironment> }> {
	const code = newEnrolmentCode();
	const now = new Date();
	return {
		code,
		update: {
			enrolment: {
				codeHash: sha256(code),
				mintedAt: now,
				expiresAt: new Date(now.getTime() + ENROLMENT_TTL_MS),
			},
		},
	};
}

function requireDeployable(): { cerea: string } {
	if (!cloudEnvironmentsEnabled()) {
		throw new CloudError(404, "not_available", "Cloud environments are not available here.");
	}
	const cerea = cloudCereaUrl();
	if (!cerea || !cloudGatewayUrl()) {
		throw new CloudError(
			503,
			"not_configured",
			"Cloud environments need this server's public address and a gateway."
		);
	}
	return { cerea };
}

/**
 * The manager refused a create for the per-user limit after Cerea had counted room for it: it holds
 * machines Cerea no longer lists (some may be on their way out), or its own
 * SANDBOX_MACHINES_PER_USER is lower. Says which.
 * The leftovers are named in the log, never removed here: they are volumes with a user's files.
 */
async function limitMismatch(userId: ObjectId, limit: number): Promise<CloudError> {
	const machines = await manager()
		.machines(owner(userId))
		.catch(() => null);
	const rows = await collections.cloudEnvironments
		.find({ userId: await ownerFilterValue(userId) }, { projection: { _id: 1 } })
		.toArray();
	const listed = new Set(rows.map((r) => r._id.toHexString()));
	const unlisted = (machines ?? []).filter((m) => !listed.has(m.id)).map((m) => m.id);
	logger.warn(
		{ limit, listed: listed.size, atManager: machines?.length ?? null, unlisted },
		"cloud environment: the manager's per-user limit refused a create Cerea had room for"
	);
	const refusal = (message: string) => new CloudError(409, "limit", message);
	if (!machines) return refusal("You have reached your limit of cloud environments.");
	if (unlisted.length === 0)
		return refusal(
			"The server that hosts cloud environments allows you fewer than Cerea does. Ask your administrator."
		);
	const beingRemoved = await collections.cloudRemovals.countDocuments({
		_id: { $in: unlisted.map((id) => new ObjectId(id)) },
	});
	return refusal(
		beingRemoved === unlisted.length
			? "An earlier cloud environment of yours is still being removed. Try again in a few minutes."
			: "The server still holds cloud environments of yours that are no longer listed, and they count towards your limit. Ask your administrator to remove them."
	);
}

/** True only when a manager that has read its machines back says it has none with this id. */
async function machineIsGone(userId: ObjectId, id: ObjectId): Promise<boolean> {
	if (!(await managerHealth()).ready) return false;
	try {
		await manager().machine(owner(userId), id.toHexString());
		return false;
	} catch (err) {
		return err instanceof SandboxError && err.code === "no_such_machine";
	}
}

export async function createFor(userId: ObjectId, rawName?: string): Promise<EnvironmentView> {
	const { cerea } = requireDeployable();
	const name = rawName === undefined ? undefined : cleanName(rawName);
	const limit = cloudEnvironmentsPerUser();
	const limitError = () =>
		new CloudError(
			409,
			"limit",
			`You have ${limit} of ${limit} cloud environments: delete one to make another.`
		);
	if (
		(await collections.cloudEnvironments.countDocuments({
			userId: await ownerFilterValue(userId),
		})) >= limit
	)
		throw limitError();
	// Without a background grant the container could enrol but never reach the gateway: say so now.
	if (!(await hasGrant(userId))) {
		throw new CloudError(
			409,
			"sign_in_again",
			"Sign in again to Cerea, then create the environment: it reaches the gateway through your sign-in."
		);
	}
	const health = await managerHealth();
	if (!health.reachable)
		throw new CloudError(503, "manager_unavailable", "The sandbox manager did not answer.");
	if (!health.runscRegistered) {
		throw new CloudError(
			503,
			"runsc_unavailable",
			"The server cannot run hosted environments safely right now."
		);
	}
	const { code, update } = await mintEnrolment();
	let env: CloudEnvironment | null = null;
	// A slot (1, 2, 3, …) is unique per user in the database: two creates that race for the last
	// place cannot both take it, and the loser counts again.
	for (let attempt = 0; attempt < 4 && !env; attempt++) {
		const rows = await collections.cloudEnvironments
			.find({ userId: await ownerFilterValue(userId) }, { projection: { slot: 1 } })
			.toArray();
		if (rows.length >= limit) throw limitError();
		const taken = new Set(rows.map((r) => r.slot));
		let slot = 1;
		while (taken.has(slot)) slot++;
		const now = new Date();
		const candidate: CloudEnvironment = {
			_id: new ObjectId(),
			userId: await writeOwnerKey(userId),
			slot,
			machineId: `cloud-${randomBytes(12).toString("hex")}`,
			name: name ?? defaultName(slot),
			status: "creating",
			startedAt: now,
			...update,
			createdAt: now,
			updatedAt: now,
		};
		try {
			await collections.cloudEnvironments.insertOne(candidate);
			env = candidate;
		} catch (err) {
			if ((err as { code?: number }).code !== 11000) throw err;
		}
	}
	if (!env) throw limitError();
	const _id = env._id;
	try {
		await manager().createMachine(owner(userId), _id.toHexString(), { code, url: cerea });
	} catch (err) {
		// The answer can be lost after the machine was made, and the container enrols by itself: an
		// environment in use is kept. Revoking it in the same write means it can never enrol from here
		// on, not even with a new code, while its machine is being removed.
		const abandoned = await collections.cloudEnvironments.updateOne(
			{ _id, "enrolment.usedAt": { $exists: false }, enrolledAt: { $exists: false } },
			{
				$unset: { enrolment: "" },
				$set: { "credential.revokedAt": new Date(), updatedAt: new Date() },
			}
		);
		const enrolled =
			abandoned.matchedCount === 0 ? await collections.cloudEnvironments.findOne({ _id }) : null;
		if (enrolled && (await machineIsGone(userId, _id))) {
			// It enrolled, and the manager then gave up on it and removed it: nothing is left to keep.
			await unpair(enrolled);
		} else if (enrolled) {
			logger.warn({ err: String(err) }, "cloud environment: enrolled though its create failed");
			await audit(userId, "cloud.create", { outcome: "ok" });
			return statusFor(userId, _id.toHexString());
		}
		// The manager's own refusal made nothing. After anything else (no answer, a failure half-way)
		// it may hold a machine: without this row nobody could see or delete it, yet it would count
		// towards the user's limit there.
		const refused =
			err instanceof SandboxError &&
			err.status >= 400 &&
			err.status < 500 &&
			// A proxy's own answer, or the second try of a create whose first one made the machine.
			err.code !== "error" &&
			err.code !== "machine_exists";
		if (!refused) await removeCloudMachine(_id, owner(userId));
		await collections.cloudEnvironments.deleteOne({ _id });
		await audit(userId, "cloud.create", { outcome: "failed" });
		if (err instanceof SandboxError && err.code === "quota_user")
			throw await limitMismatch(userId, limit);
		throw managerFailure(err);
	}
	await collections.cloudEnvironments.updateOne(
		{ _id },
		{ $set: { status: "running", startedAt: new Date(), updatedAt: new Date() } }
	);
	await audit(userId, "cloud.create", { outcome: "ok" });
	return statusFor(userId, _id.toHexString());
}

/** The user's own environment with this id. Every call below goes through here: no id is ever trusted on its own. */
async function ownEnvironment(userId: ObjectId, id: string): Promise<CloudEnvironment> {
	const env = await collections.cloudEnvironments.findOne({
		_id: parseId(id),
		userId: await ownerFilterValue(userId),
	});
	if (!env) throw new CloudError(404, "none", "No such cloud environment.");
	return env;
}

/** `managerFailure` for a call about one machine, which the manager may no longer have. */
async function machineFailure(userId: ObjectId, id: ObjectId, err: unknown): Promise<CloudError> {
	if (!(err instanceof SandboxError) || err.code !== "no_such_machine") return managerFailure(err);
	// A manager that has just started says the same of every machine until it has read them back.
	if (await machineIsGone(userId, id))
		return new CloudError(
			410,
			"machine_gone",
			"The server no longer has this environment or its files. Delete it."
		);
	return new CloudError(
		503,
		"manager_unavailable",
		"The server that hosts cloud environments is still starting. Try again in a moment."
	);
}

export async function stopFor(userId: ObjectId, id: string): Promise<EnvironmentView> {
	// The administrator's switch does not come into it: what runs can still be stopped.
	if (!machinesDeployed()) {
		throw new CloudError(404, "not_available", "Cloud environments are not available here.");
	}
	const env = await ownEnvironment(userId, id);
	await refuseWhileCreating(userId, id);
	try {
		await manager().stopMachine(owner(userId), id);
	} catch (err) {
		throw await machineFailure(userId, env._id, err);
	}
	await collections.cloudEnvironments.updateOne(
		{ _id: env._id },
		{ $set: { status: "stopped", updatedAt: new Date() } }
	);
	await audit(userId, "cloud.stop", { outcome: "ok" });
	return statusFor(userId, id);
}

export async function startFor(userId: ObjectId, id: string): Promise<EnvironmentView> {
	const { cerea } = requireDeployable();
	const env = await ownEnvironment(userId, id);
	if (env.credential?.revokedAt) {
		throw new CloudError(
			409,
			"delete_pending",
			"This environment can no longer connect. Delete it again to remove it, then create a new one."
		);
	}
	// A new code would not reach a container that is already on its way up with the old one.
	if ((await statusFor(userId, id)).creating) throw alreadyStarting();
	if (inFlight(env)) throw alreadyStarting();
	// An environment that never enrolled gets a fresh code (the earlier one stops working); one
	// that did needs none: its credential is on its volume.
	const minted = env.enrolledAt ? undefined : await mintEnrolment();
	const startedAt = new Date();
	// One write, and only over what was read: of two starts at once, one finds the row changed.
	const claimed = await collections.cloudEnvironments.updateOne(
		{
			_id: env._id,
			status: env.status,
			startedAt: env.startedAt ?? { $exists: false },
			"credential.revokedAt": { $exists: false },
		},
		{ $set: { status: "creating", startedAt, updatedAt: startedAt, ...minted?.update } }
	);
	if (claimed.matchedCount === 0) throw alreadyStarting();
	try {
		await manager().startMachine(owner(userId), id, minted && { code: minted.code, url: cerea });
	} catch (err) {
		// With no answer the container may still come up with the new code: that one is kept.
		const refused = err instanceof SandboxError && err.status > 0 && err.code !== "error";
		const restore: Partial<CloudEnvironment> = { status: env.status, updatedAt: new Date() };
		const unset: Record<string, ""> = {};
		if (env.startedAt) restore.startedAt = env.startedAt;
		else unset.startedAt = "";
		if (minted && refused) {
			if (env.enrolment) restore.enrolment = env.enrolment;
			else unset.enrolment = "";
		}
		// Not over a container that enrolled meanwhile.
		await collections.cloudEnvironments.updateOne(
			{ _id: env._id, status: "creating", startedAt },
			{ $set: restore, ...(Object.keys(unset).length ? { $unset: unset } : {}) }
		);
		throw await machineFailure(userId, env._id, err);
	}
	await collections.cloudEnvironments.updateOne(
		{ _id: env._id },
		{ $set: { status: "running", startedAt: new Date(), updatedAt: new Date() } }
	);
	await audit(userId, "cloud.start", { outcome: "ok" });
	return statusFor(userId, id);
}

/**
 * Renames an environment. Its machine row (the name the Agents panel shows) and the tokens that
 * carry the name to the machine link change with it, so the next connection does not put the old
 * name back.
 */
export async function renameFor(
	userId: ObjectId,
	id: string,
	rawName: unknown
): Promise<EnvironmentView> {
	const name = cleanName(rawName);
	const env = await ownEnvironment(userId, id);
	await collections.cloudEnvironments.updateOne(
		{ _id: env._id },
		{ $set: { name, updatedAt: new Date() } }
	);
	await collections.codeDevices.updateOne(
		{ userId: await ownerFilterValue(userId), cloudEnvironmentId: env._id },
		{ $set: { name, updatedAt: new Date() } }
	);
	await collections.cloudEnvTokens.updateMany(
		{ environmentId: env._id },
		{ $set: { machineName: name } }
	);
	await audit(userId, "cloud.rename", { outcome: "ok" });
	return statusFor(userId, id, { live: false });
}

/**
 * Takes away what the environment holds at Cerea: its credential, its tokens, its machine row (a
 * tombstone, so the machine id can never pair again), its schedules and attachments.
 */
async function unpair(env: CloudEnvironment): Promise<void> {
	await collections.cloudEnvironments.updateOne(
		{ _id: env._id },
		{
			$set: { "credential.revokedAt": new Date(), updatedAt: new Date() },
			$unset: { enrolment: "" },
		}
	);
	await collections.cloudEnvTokens.deleteMany({ environmentId: env._id });
	// By the environment alone: on a merge the machine's row may already be the other account's.
	const device = await collections.codeDevices.findOne({ cloudEnvironmentId: env._id });
	if (!device) return;
	await collections.codeDevices.updateOne(
		{ _id: device._id },
		{
			$set: { status: "revoked", updatedAt: new Date() },
			$unset: { browserDefault: "", browserDefaultAt: "" },
		}
	);
	// On a merge, both accounts: the row may have moved while its schedules have not yet.
	const accounts = new Map<string, ObjectId>();
	for (const key of [env.userId, device.userId]) {
		const accountId = await userIdOfOwner(key);
		if (accountId) accounts.set(accountId.toHexString(), accountId);
	}
	const id = device._id.toHexString();
	dropMachineConnection(id, 4403, "the cloud environment was deleted");
	void deleteCodeDeviceAttachments(id).catch((err) =>
		logger.error({ err, deviceId: id }, "cloud environment: attachments not removed")
	);
	for (const accountId of accounts.values()) {
		void onDeviceRemoved(accountId, id);
		void disableSchedulesForDevice(accountId, id).catch((err) =>
			logger.error({ err, deviceId: id }, "cloud environment: schedules not switched off")
		);
	}
}

/** Asks the manager to remove the machine; a failure leaves the row, marked, to be deleted again. */
async function removeForDelete(userId: ObjectId, id: string, env: CloudEnvironment): Promise<void> {
	try {
		await manager().deleteMachine(owner(userId), id);
	} catch (err) {
		if (err instanceof SandboxError && (err.status === 404 || err.code === "no_such_machine")) {
			// Gone, or a manager that has just started and not read its machines back yet: the removal
			// tells the two apart, and tries again for as long as it takes.
			await removeCloudMachine(env._id, owner(userId));
		} else {
			// The manager's own refusal (the window closed on us between the check and the call) is
			// not a failed delete: do not mark the environment failed.
			if (err instanceof SandboxError && err.code === "environment_busy") throw busyError();
			await collections.cloudEnvironments.updateOne(
				{ _id: env._id },
				{
					$set: {
						status: "failed",
						lastError: "delete pending: the manager could not remove the container; try again",
						updatedAt: new Date(),
					},
				}
			);
			throw managerFailure(err);
		}
	}
}

export async function deleteFor(userId: ObjectId, id: string): Promise<void> {
	const env = await ownEnvironment(userId, id);
	// Before the credential is taken away: a refused delete must leave the environment working.
	await refuseWhileCreating(userId, id);
	// The manager would answer busy to a delete under a start, with the credential already gone.
	if (inFlight(env)) throw busyError();
	// The credential goes first: whatever happens to the container, it can no longer reach anything.
	await unpair(env);
	// No manager to ask: the removal is recorded for the day there is one, as account erasure does.
	if (!machinesDeployed()) await removeCloudMachine(env._id, owner(userId));
	else await removeForDelete(userId, id, env);
	await collections.cloudEnvironments.deleteOne({ _id: env._id });
	await audit(userId, "cloud.delete", { outcome: "ok" });
}

/**
 * For account erasure and merge: every environment of the user goes, returning how many rows did.
 * The manager is asked to remove the machines whatever the administrator's switch says; what it
 * cannot remove now is recorded and tried again (`removals.ts`). The tries run side by side, so a
 * manager that does not answer holds the caller up only once.
 */
export async function deleteCloudEnvironmentFor(userId: ObjectId): Promise<number> {
	const envs = await collections.cloudEnvironments
		.find({ userId: await ownerFilterValue(userId) })
		.toArray();
	for (const env of envs) await unpair(env);
	await Promise.all(envs.map((env) => removeCloudMachine(env._id, owner(userId))));
	const { deletedCount } = await collections.cloudEnvironments.deleteMany({
		_id: { $in: envs.map((env) => env._id) },
	});
	return deletedCount;
}

// --- the container's side: enrol, token, revoke -----------------------------------------------

export interface EnrolGrant {
	machineId: string;
	machineName: string;
	tokenEndpoint: string;
	revocationEndpoint: string;
	refreshToken: string;
	clientId: string;
	gateway: string;
	issuer: string;
}

/**
 * Trades the one-time code for the environment's credential. Atomic: the code is marked used in
 * the same write that finds it, so two redemptions cannot both succeed. Refused alike for an
 * unknown, used, expired or superseded code, and for a user who is gone.
 */
export async function redeemEnrolment(code: string): Promise<EnrolGrant> {
	const refused = new CloudError(403, "refused", "That enrolment code is not valid.");
	if (!cloudEnvironmentsEnabled() || !code.startsWith(CODE_PREFIX) || code.length > 200)
		throw refused;
	const now = new Date();
	const claimed = await collections.cloudEnvironments.findOneAndUpdate(
		{
			"enrolment.codeHash": sha256(code),
			"enrolment.usedAt": { $exists: false },
			"enrolment.expiresAt": { $gt: now },
			"credential.revokedAt": { $exists: false },
		},
		{ $set: { "enrolment.usedAt": now, updatedAt: now } },
		{ returnDocument: "after" }
	);
	// The claimed document, null when nothing matched.
	const env = claimed;
	if (!env) {
		logger.warn("cloud environment: an enrolment code was refused");
		throw refused;
	}
	const accountId = await userIdOfOwner(env.userId);
	const user =
		accountId && (await collections.users.findOne({ _id: accountId }, { projection: { _id: 1 } }));
	if (!user) throw refused;
	const { credential, hash } = newCredential(env._id);
	await collections.cloudEnvironments.updateOne(
		{ _id: env._id },
		{
			$set: {
				credential: { hash, createdAt: now },
				enrolledAt: now,
				status: "running",
				updatedAt: now,
			},
			$unset: { lastError: "" },
		}
	);
	await audit(env.userId, "cloud.enrol", { outcome: "ok" });
	const cerea = cloudCereaUrl();
	return {
		machineId: env.machineId,
		machineName: env.name,
		tokenEndpoint: `${cerea}/api/v2/code/cloud/token`,
		revocationEndpoint: `${cerea}/api/v2/code/cloud/revoke`,
		refreshToken: credential,
		clientId: machineClientId(),
		gateway: cloudGatewayUrl(),
		issuer: (() => {
			try {
				return machineIssuer();
			} catch {
				return "";
			}
		})(),
	};
}

async function environmentForCredential(credential: string): Promise<CloudEnvironment | null> {
	if (!credential.startsWith(CREDENTIAL_PREFIX) || credential.length > 200) return null;
	const dot = credential.indexOf(".");
	const id = credential.slice(CREDENTIAL_PREFIX.length, dot);
	if (dot < 0 || !/^[0-9a-f]{24}$/.test(id)) return null;
	const env = await collections.cloudEnvironments.findOne({ _id: new ObjectId(id) });
	if (!env?.credential || env.credential.revokedAt) return null;
	return safeEqual(env.credential.hash, sha256(credential.slice(dot + 1))) ? env : null;
}

export type CloudTokenResult =
	| { ok: true; accessToken: string; expiresIn: number }
	| {
			ok: false;
			status: 400 | 503;
			error: "invalid_grant" | "temporarily_unavailable";
			description: string;
	  };

/**
 * The environment's refresh grant: its credential for a short-lived access token, the user's own,
 * from their background grant. The token is remembered by hash so the machine link can recognise it
 * (and only for this machine id).
 */
export async function tokenForCredential(credential: string): Promise<CloudTokenResult> {
	const env = cloudEnvironmentsEnabled() ? await environmentForCredential(credential) : null;
	if (!env)
		return {
			ok: false,
			status: 400,
			error: "invalid_grant",
			description: "The credential is not valid.",
		};
	const unavailable = (description: string): CloudTokenResult => ({
		ok: false,
		status: 503,
		error: "temporarily_unavailable",
		description,
	});
	// The grant and the manager are the account's, whichever key the row carries (ADR 0161).
	const accountId = await userIdOfOwner(env.userId);
	if (!accountId) return unavailable("The environment's owner must sign in to Cerea again.");
	let access: { value: string; expiresAt: Date };
	try {
		access = await accessTokenFor(accountId, { lockWaitMs: 5_000 });
	} catch (err) {
		if (err instanceof GrantMissingError || err instanceof GrantRefusedError) {
			return unavailable("The environment's owner must sign in to Cerea again.");
		}
		if (err instanceof GrantBusyError) return unavailable("Try again in a moment.");
		logger.warn({ err: String(err) }, "cloud environment: no access token for an environment");
		return unavailable("The identity provider did not answer.");
	}
	const grant = await findOwnedRow(
		collections.scheduleGrants,
		env.userId,
		{},
		{ projection: { sub: 1 } }
	);
	const sub = grant?.sub ?? "";
	if (!sub) return unavailable("The environment's owner must sign in to Cerea again.");
	const expiresInSeconds = Math.max(
		30,
		Math.floor((access.expiresAt.getTime() - Date.now()) / 1000)
	);
	const exp = Math.floor(access.expiresAt.getTime() / 1000);
	await collections.cloudEnvTokens.updateOne(
		// One row per (token, environment): a user's access token is the same string for every one of
		// their environments, so a row keyed by the token alone would hand it to the last one only.
		{ tokenHash: sha256(access.value), environmentId: env._id },
		{
			$set: {
				userId: await writeOwnerKey(env.userId),
				machineId: env.machineId,
				machineName: env.name,
				sub,
				exp,
				expireAt: new Date(access.expiresAt.getTime() + 120_000),
			},
			$setOnInsert: { _id: new ObjectId() },
		},
		{ upsert: true }
	);
	return { ok: true, accessToken: access.value, expiresIn: expiresInSeconds };
}

/** RFC 7009: the environment revokes its own credential (a revoked machine does this). Always succeeds. */
export async function revokeCredential(credential: string): Promise<void> {
	const env = await environmentForCredential(credential);
	if (!env) return;
	await collections.cloudEnvironments.updateOne(
		{ _id: env._id },
		{ $set: { "credential.revokedAt": new Date(), updatedAt: new Date() } }
	);
	await collections.cloudEnvTokens.deleteMany({ environmentId: env._id });
	await audit(env.userId, "cloud.credential.revoke", { outcome: "ok" });
}

export interface CloudLinkPrincipal {
	userId: ObjectId;
	environmentId: ObjectId;
	machineId: string;
	machineName: string;
	sub: string;
	exp: number;
}

/**
 * Whether a machine-link bearer is an access token Cerea handed to a cloud environment, and whose.
 * The link then binds it to that environment's machine id and that user; any other token takes the
 * ordinary path (the identity provider's own, validated by signature).
 */
export async function cloudLinkPrincipal(
	token: string,
	machineId?: string
): Promise<CloudLinkPrincipal | null> {
	// The same token may be held by several environments of one user: the machine id picks the row.
	const row = await collections.cloudEnvTokens.findOne({
		tokenHash: sha256(token),
		...(machineId !== undefined ? { machineId } : {}),
	});
	if (!row || row.exp * 1000 < Date.now() - 60_000) return null;
	const env = await collections.cloudEnvironments.findOne({
		_id: row.environmentId,
		userId: await ownerFilterValue(row.userId),
	});
	if (!env?.credential || env.credential.revokedAt || env.machineId !== row.machineId) return null;
	const accountId = await userIdOfOwner(row.userId);
	if (!accountId) return null;
	return {
		userId: accountId,
		environmentId: row.environmentId,
		machineId: row.machineId,
		machineName: row.machineName,
		sub: row.sub,
		exp: row.exp,
	};
}
