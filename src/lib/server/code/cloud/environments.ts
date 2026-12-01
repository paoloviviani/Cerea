/**
 * Cloud environments (ADR 0130): create, stop, start and delete a user's hosted galopin, and the
 * three sessionless exchanges the container itself makes (the one-time enrolment, the token, the
 * revocation).
 *
 * What enters the container: a one-time code (10 minutes, one use, bound to this user and this
 * environment), the environment's own credential the code is traded for, and short-lived access
 * tokens Cerea hands out for that credential from the user's background grant. Never an IdP
 * refresh token, a password or a Cerea session cookie.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import { sandboxSettings } from "$lib/server/sandbox/boot";
import { SandboxClient, SandboxError, type SandboxMachine } from "$lib/server/sandbox/client";
import { recordCodeAuditRow } from "$lib/server/code/audit";
import { dropMachineConnection, isMachineOnline } from "$lib/server/code/machines";
import { machineClientId, machineIssuer } from "$lib/server/code/machineAuth";
import { deleteCodeDeviceAttachments } from "$lib/server/codeAttachments";
import { disableSchedulesForDevice } from "$lib/server/code/scheduleAgentExecutor";
import {
	GrantBusyError,
	GrantMissingError,
	GrantRefusedError,
	accessTokenFor,
	hasGrant,
} from "$lib/server/schedules/grants";
import type { CloudEnvironment } from "$lib/types/CloudEnvironment";
import {
	cloudCereaUrl,
	cloudEnvironmentsEnabled,
	cloudEnvironmentsOffReason,
	cloudGatewayUrl,
} from "./settings";

export const CLOUD_ENV_NAME = "Cloud environment";
/** The one-time code lives this long. */
export const ENROLMENT_TTL_MS = 10 * 60_000;
const CODE_PREFIX = "cenrol_";
const CREDENTIAL_PREFIX = "cenv_";

export class CloudError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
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
	const settings = sandboxSettings();
	if (!settings.config)
		throw new CloudError(503, "manager_unavailable", "The sandbox manager is not configured.");
	return new SandboxClient({ url: settings.config.url, token: settings.config.token });
}

const owner = (userId: ObjectId) => userId.toHexString();

function managerFailure(err: unknown): CloudError {
	if (err instanceof SandboxError) {
		if (err.code === "runsc_unavailable") {
			return new CloudError(
				503,
				"runsc_unavailable",
				"The server cannot run hosted environments safely right now."
			);
		}
		if (err.code === "quota_exceeded")
			return new CloudError(429, "capacity", "The server has no room for another environment.");
		if (err.code === "machines_disabled")
			return new CloudError(
				403,
				"not_deployed",
				"Hosted environments are not enabled on this server."
			);
		if (err.code === "disk_full")
			return new CloudError(409, "disk_full", "The environment's disk is over its limit.");
		if (err.status === 0)
			return new CloudError(503, "manager_unavailable", "The sandbox manager did not answer.");
	}
	logger.warn({ err: String(err) }, "cloud environment: the manager failed a call");
	return new CloudError(502, "manager_error", "The sandbox manager could not do that.");
}

async function audit(
	userId: ObjectId,
	action: string,
	extra: { deviceId?: string; outcome?: string } = {}
) {
	await recordCodeAuditRow(userId, { action, ...extra });
}

// --- availability and status ---------------------------------------------------------

export interface Availability {
	enabled: boolean;
	/** Why it is off: the operator never deployed it, or the administrator turned it off. */
	reason: "not_deployed" | "admin_off" | null;
	manager: { reachable: boolean; runscRegistered: boolean; ready: boolean } | null;
	/** Whether an environment of this user would reach the gateway: their background grant is what mints its tokens. */
	gatewayAccess: { available: boolean; reason: "sign_in_again" | "no_gateway" | null };
	environment: EnvironmentView | null;
}

export interface EnvironmentView {
	id: string;
	name: string;
	/** starting: made, not yet connected; ready: connected; stopped; failed. */
	state: "starting" | "ready" | "stopped" | "failed";
	deviceId: string | null;
	machine: {
		state: "running" | "stopped";
		diskMb: number | null;
		limits: { memoryMb: number | null; cpus: number | null; diskMb: number | null };
		idleStopMinutes: number | null;
	} | null;
	createdAt: string;
	error: string | null;
}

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

export async function availabilityFor(userId: ObjectId): Promise<Availability> {
	const enabled = cloudEnvironmentsEnabled();
	const reason = cloudEnvironmentsOffReason();
	if (!enabled) {
		return {
			enabled: false,
			reason,
			manager: null,
			gatewayAccess: { available: false, reason: null },
			environment: null,
		};
	}
	const [health, grant, environment] = await Promise.all([
		managerHealth(),
		hasGrant(userId),
		statusFor(userId, { live: false }),
	]);
	const gatewayAccess: Availability["gatewayAccess"] = !cloudGatewayUrl()
		? { available: false, reason: "no_gateway" }
		: grant
			? { available: true, reason: null }
			: { available: false, reason: "sign_in_again" };
	return { enabled: true, reason: null, manager: health, gatewayAccess, environment };
}

export async function statusFor(
	userId: ObjectId,
	options: { live?: boolean } = {}
): Promise<EnvironmentView | null> {
	const env = await collections.cloudEnvironments.findOne({ userId });
	if (!env) return null;
	const device = await collections.codeDevices.findOne({ userId, cloudEnvironmentId: env._id });
	let machine: SandboxMachine | null = null;
	if (options.live !== false && cloudEnvironmentsEnabled()) {
		machine = await manager()
			.machine(owner(userId))
			.catch(() => null);
	}
	const online = device ? isMachineOnline(device._id.toHexString()) : false;
	const state: EnvironmentView["state"] =
		env.status === "failed"
			? "failed"
			: env.status === "stopped" || machine?.state === "stopped"
				? "stopped"
				: // Ready only once connected and paired, and once the container that carried the one-time
					// code has been replaced by one that does not (the manager does it within seconds).
					online && device?.status === "paired" && machine?.enrolment_in_env !== true
					? "ready"
					: "starting";
	return {
		id: env._id.toHexString(),
		name: env.name,
		state,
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
				}
			: null,
		createdAt: env.createdAt.toISOString(),
		error: env.lastError ?? null,
	};
}

// --- create, stop, start, delete ---------------------------------------------------------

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

export async function createFor(userId: ObjectId): Promise<EnvironmentView> {
	const { cerea } = requireDeployable();
	if (await collections.cloudEnvironments.findOne({ userId }, { projection: { _id: 1 } })) {
		throw new CloudError(409, "exists", "You already have a cloud environment.");
	}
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
	const now = new Date();
	const _id = new ObjectId();
	const { code, update } = await mintEnrolment();
	const env: CloudEnvironment = {
		_id,
		userId,
		machineId: `cloud-${randomBytes(12).toString("hex")}`,
		name: CLOUD_ENV_NAME,
		status: "creating",
		...update,
		createdAt: now,
		updatedAt: now,
	};
	try {
		await collections.cloudEnvironments.insertOne(env);
	} catch (err) {
		if ((err as { code?: number }).code === 11000)
			throw new CloudError(409, "exists", "You already have a cloud environment.");
		throw err;
	}
	try {
		await manager().createMachine(owner(userId), { code, url: cerea });
	} catch (err) {
		await collections.cloudEnvironments.deleteOne({ _id });
		await audit(userId, "cloud.create", { outcome: "failed" });
		if (err instanceof SandboxError && err.code === "machine_exists") {
			throw new CloudError(409, "exists", "A hosted machine already exists for you on the server.");
		}
		throw managerFailure(err);
	}
	await collections.cloudEnvironments.updateOne(
		{ _id },
		{ $set: { status: "running", updatedAt: new Date() } }
	);
	await audit(userId, "cloud.create", { outcome: "ok" });
	return (await statusFor(userId)) as EnvironmentView;
}

async function ownEnvironment(userId: ObjectId): Promise<CloudEnvironment> {
	const env = await collections.cloudEnvironments.findOne({ userId });
	if (!env) throw new CloudError(404, "none", "You have no cloud environment.");
	return env;
}

export async function stopFor(userId: ObjectId): Promise<EnvironmentView> {
	const env = await ownEnvironment(userId);
	try {
		await manager().stopMachine(owner(userId));
	} catch (err) {
		throw managerFailure(err);
	}
	await collections.cloudEnvironments.updateOne(
		{ _id: env._id },
		{ $set: { status: "stopped", updatedAt: new Date() } }
	);
	await audit(userId, "cloud.stop", { outcome: "ok" });
	return (await statusFor(userId)) as EnvironmentView;
}

export async function startFor(userId: ObjectId): Promise<EnvironmentView> {
	const { cerea } = requireDeployable();
	const env = await ownEnvironment(userId);
	// An environment that never enrolled gets a fresh code (the earlier one stops working); one
	// that did needs none: its credential is on its volume.
	let enrolment: { code: string; url: string } | undefined;
	if (!env.enrolledAt) {
		const minted = await mintEnrolment();
		await collections.cloudEnvironments.updateOne(
			{ _id: env._id },
			{ $set: minted.update as Partial<CloudEnvironment> }
		);
		enrolment = { code: minted.code, url: cerea };
	}
	try {
		await manager().startMachine(owner(userId), enrolment);
	} catch (err) {
		throw managerFailure(err);
	}
	await collections.cloudEnvironments.updateOne(
		{ _id: env._id },
		{ $set: { status: "running", updatedAt: new Date() } }
	);
	await audit(userId, "cloud.start", { outcome: "ok" });
	return (await statusFor(userId)) as EnvironmentView;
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
	const device = await collections.codeDevices.findOne({
		userId: env.userId,
		cloudEnvironmentId: env._id,
	});
	if (!device) return;
	await collections.codeDevices.updateOne(
		{ _id: device._id },
		{
			$set: { status: "revoked", updatedAt: new Date() },
			$unset: { browserDefault: "", browserDefaultAt: "" },
		}
	);
	const id = device._id.toHexString();
	dropMachineConnection(id, 4403, "the cloud environment was deleted");
	void deleteCodeDeviceAttachments(id).catch((err) =>
		logger.error({ err, deviceId: id }, "cloud environment: attachments not removed")
	);
	void disableSchedulesForDevice(env.userId, id).catch((err) =>
		logger.error({ err, deviceId: id }, "cloud environment: schedules not switched off")
	);
}

export async function deleteFor(userId: ObjectId): Promise<void> {
	const env = await ownEnvironment(userId);
	// The credential goes first: whatever happens to the container, it can no longer reach anything.
	await unpair(env);
	try {
		await manager().deleteMachine(owner(userId));
	} catch (err) {
		if (!(err instanceof SandboxError && (err.status === 404 || err.code === "no_such_machine"))) {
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
	await collections.cloudEnvironments.deleteOne({ _id: env._id });
	await audit(userId, "cloud.delete", { outcome: "ok" });
}

/** For account erasure and merge: the same as a delete, best effort, returning how many rows went. */
export async function deleteCloudEnvironmentFor(userId: ObjectId): Promise<number> {
	const env = await collections.cloudEnvironments.findOne({ userId });
	if (!env) return 0;
	await unpair(env);
	if (cloudEnvironmentsEnabled()) {
		await manager()
			.deleteMachine(owner(userId))
			.catch((err) =>
				logger.warn(
					{ err: String(err) },
					"cloud environment: the manager did not remove it on erasure"
				)
			);
	}
	return (await collections.cloudEnvironments.deleteOne({ _id: env._id })).deletedCount ?? 0;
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
	// Driver 5: the claimed document is `.value` (null when nothing matched).
	const env = claimed.value;
	if (!env) {
		logger.warn("cloud environment: an enrolment code was refused");
		throw refused;
	}
	const user = await collections.users.findOne({ _id: env.userId }, { projection: { _id: 1 } });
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
	let access: { value: string; expiresAt: Date };
	try {
		access = await accessTokenFor(env.userId, { lockWaitMs: 5_000 });
	} catch (err) {
		if (err instanceof GrantMissingError || err instanceof GrantRefusedError) {
			return unavailable("The environment's owner must sign in to Cerea again.");
		}
		if (err instanceof GrantBusyError) return unavailable("Try again in a moment.");
		logger.warn({ err: String(err) }, "cloud environment: no access token for an environment");
		return unavailable("The identity provider did not answer.");
	}
	const grant = await collections.scheduleGrants.findOne(
		{ userId: env.userId },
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
		{ tokenHash: sha256(access.value) },
		{
			$set: {
				userId: env.userId,
				environmentId: env._id,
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
export async function cloudLinkPrincipal(token: string): Promise<CloudLinkPrincipal | null> {
	const row = await collections.cloudEnvTokens.findOne({ tokenHash: sha256(token) });
	if (!row || row.exp * 1000 < Date.now() - 60_000) return null;
	const env = await collections.cloudEnvironments.findOne({
		_id: row.environmentId,
		userId: row.userId,
	});
	if (!env?.credential || env.credential.revokedAt || env.machineId !== row.machineId) return null;
	return {
		userId: row.userId,
		environmentId: row.environmentId,
		machineId: row.machineId,
		machineName: row.machineName,
		sub: row.sub,
		exp: row.exp,
	};
}
