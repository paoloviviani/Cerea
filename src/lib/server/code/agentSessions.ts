/**
 * Starting and prompting a coding session from the server, with no browser: the one place the
 * scheduled-action executor (`scheduleAgentExecutor.ts`) and the chat's `agent_*` tools
 * (`textGeneration/builtinTools/agentSessionTools.ts`, ADR 0106) get their session from, so the
 * two cannot drift. Everything goes over the same `MachineLink` ops the /code panel uses:
 * `session.create`, `session.setMode`/`setModel`, `session.setPermissionMode`, `session.prompt`.
 *
 * Also here: resolving a device the caller owns (any other id is refused as if it did not exist)
 * and the session-state words shared by the tools.
 */
import { visiblePendingPermissions } from "#lib/server/review/wording.ts";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { forgetEarlierSession } from "#lib/server/code/reusedSessionId.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import {
	recordPromptOrigin,
	recordSessionCreated,
	type PromptSource,
} from "#lib/server/code/messageOrigins.ts";
import { allowsModel, isGatewayModel } from "#lib/server/code/modelPolicy.ts";
import { ownModelsAllowed } from "#lib/server/code/ownModels.ts";
import { isCustomModelId } from "#lib/utils/customModelId.ts";
import {
	OpError,
	stepToWire,
	type AutoClasses,
	type PermissionStep,
	type Session,
} from "#lib/types/machineProtocol.ts";
import { CONNECTORS_ONLY_REFUSAL, isConnectorsDevice } from "#lib/server/code/deviceMode.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { hasBackgroundWork } from "#lib/utils/sessionWork.ts";

/** A device of this user's, by its hex id. A malformed id or somebody else's row is `null`. */
export async function ownedDevice(userId: ObjectId, deviceId: string): Promise<CodeDevice | null> {
	let _id: ObjectId;
	try {
		_id = new ObjectId(deviceId);
	} catch {
		return null;
	}
	return collections.codeDevices.findOne({ _id, userId: await ownerFilterValue(userId) });
}

/**
 * Why a check refused a target or a model: the machine's own policy ("policy"), a model it
 * does not offer ("not-offered"), or a machine that could not be asked ("unreachable").
 */
export type ModelRefusal = "policy" | "not-offered" | "unreachable";

/** The user-facing sentence for a refusal. API routes and save paths share it, and say
 * whose computer it is about. */
export function modelRefusalMessage(reason: ModelRefusal, subject = "This computer"): string {
	switch (reason) {
		case "policy":
			return `${subject} offers only the gateway's models.`;
		case "not-offered":
			return `${subject} does not offer that model.`;
		case "unreachable":
			return `${subject} could not be asked about its models right now; try again when it is online.`;
	}
}

/**
 * The checks a target machine passes before anything is stored or sent: it is the caller's own,
 * it is paired, and (when a model is named) the machine may drive that model. The refusals are
 * the same words the schedules API has always used.
 *
 * `allowUnreachable` is for save paths (a schedule or a project profile): an offline machine
 * can still be chosen because it cannot be asked, so a model that cannot be confirmed now is
 * kept and checked again when it is driven. A policy or not-offered refusal still fails.
 */
export async function checkOwnedTarget(
	userId: ObjectId,
	input: { deviceId: string; modelId?: string; workspaceId?: string; backend?: string },
	options: { allowUnreachable?: boolean } = {}
): Promise<{ ok: true; device: CodeDevice } | { ok: false; error: string }> {
	const device = await ownedDevice(userId, input.deviceId);
	if (!device) return { ok: false, error: "That computer is not one of yours." };
	if (device.status !== "paired") return { ok: false, error: "That machine is not paired." };
	if (isConnectorsDevice(device)) return { ok: false, error: CONNECTORS_ONLY_REFUSAL };
	if (input.modelId) {
		const check = await modelDrivable(
			new MachineLink(device._id.toString()),
			device,
			input.modelId,
			input.workspaceId,
			input.backend
		);
		if (!check.ok && !(options.allowUnreachable && check.reason === "unreachable")) {
			return { ok: false, error: modelRefusalMessage(check.reason) };
		}
	}
	return { ok: true, device };
}

/**
 * Whether this machine may drive a model named by its id. The id must be one the machine
 * itself offers under the gateway provider (galopin stamps it on engines that reach their
 * models only through its proxy: Vibe's bare aliases), or a gateway id, or the machine
 * allows models outside the gateway. A custom model is never driven. The offer is asked from the machine
 * (with the workspace when one is named, else without, as the model lists do), so an id the
 * machine did not offer is refused. An unreachable machine is refused, and says so.
 */
export async function modelDrivable(
	link: MachineLink,
	device: Pick<CodeDevice, "policy">,
	modelId: string,
	workspaceId?: string,
	/** The agent asked for its models; absent, the computer's default. */
	backend?: string
): Promise<{ ok: true } | { ok: false; reason: ModelRefusal }> {
	if (isCustomModelId(modelId)) return { ok: false, reason: "policy" };
	if (allowsModel(device, { id: modelId }, await ownModelsAllowed())) return { ok: true };
	const offer = async (workspaceArgs: { workspaceId?: string }) =>
		(await link.backendModels({ ...(backend ? { backend } : {}), ...workspaceArgs })).models;
	let models;
	try {
		try {
			models = await offer(workspaceId ? { workspaceId } : {});
		} catch (err) {
			// An unknown workspace is asked once more without it, as the model lists are.
			if (!workspaceId || !(err instanceof OpError) || err.code !== "not_found") throw err;
			models = await offer({});
		}
	} catch {
		return { ok: false, reason: "unreachable" };
	}
	const offered = models.find((m) => m.id === modelId);
	if (!offered) return { ok: false, reason: "not-offered" };
	// A bare alias has no gateway prefix: only the provider the machine stamped says whether
	// it bills through the gateway. The same predicate the panel's list uses.
	return isGatewayModel(offered) ? { ok: true } : { ok: false, reason: "policy" };
}

/** The name of a workspace on a live machine, or `null` when the machine has no such workspace. */
export async function workspaceNameOn(
	link: MachineLink,
	workspaceId: string
): Promise<string | null> {
	const { workspaces } = await link.workspaceList();
	return workspaces.find((w) => w.id === workspaceId)?.name ?? null;
}

/** How long a child may be silent before it stops counting as working. */
const CHILD_STALE_MS = 6 * 3600_000;

/**
 * Why a session cannot take a prompt right now, or `null` when it can. `commands: false` leaves its
 * background commands out: a session whose only work is one is idle and takes a prompt.
 */
export function busyReason(session: Session, { commands = true } = {}): string | null {
	if (visiblePendingPermissions(session) > 0) return "is waiting for an approval";
	if (session.status === "busy" || session.status === "retry") return "is still working";
	// opencode 2 subagents run in the background: an idle parent can have children at work
	// (or waiting for an approval), and a scheduled run is not finished until they are.
	// A child counted as working but silent for hours (its idle was missed) must not hold the
	// session forever: the parent's own last update is the clock.
	const stale = Date.now() - Date.parse(session.updatedAt) > CHILD_STALE_MS;
	if ((session.childSummary?.waiting ?? 0) > 0 && !stale)
		return "has a subagent waiting for an approval";
	if ((session.childSummary?.running ?? 0) > 0 && !stale) return "has subagents still working";
	// No clock here: the computer itself stops waiting for an old command.
	if (commands && (session.background?.running ?? 0) > 0)
		return "has background commands still running";
	return null;
}

/** The state words the chat tools and the session card speak. */
export type AgentSessionState = "idle" | "working" | "needs-you" | "error" | "offline";

export function sessionState(session: Session, openQuestions = 0): AgentSessionState {
	if (visiblePendingPermissions(session) > 0 || openQuestions > 0) return "needs-you";
	if (session.status === "busy" || session.status === "retry") return "working";
	if ((session.childSummary?.waiting ?? 0) > 0) return "needs-you";
	if (hasBackgroundWork(session)) return "working";
	if (session.status === "error") return "error";
	return "idle";
}

/** Names the step that failed, so a caller can phrase its own outcome. */
export class AgentStepError extends Error {
	constructor(
		readonly step: "create" | "model" | "permission" | "prompt",
		readonly original: unknown,
		/** The session, once it was created: it exists even though a later step failed. */
		readonly sessionId?: string
	) {
		super(original instanceof Error ? original.message : String(original));
	}
}

/**
 * A new session on a workspace, or `existing` reused with its mode set when it differs. Its model
 * is only asked for here: every caller makes sure of it with `ensureModel` before a prompt goes. A
 * new session with no mode is on `plan`, the strictest: a caller that sets a step passes the mode
 * that goes with it.
 */
export async function createOrReuseSession(
	link: MachineLink,
	input: {
		/** Whose computer it is: a session created here is recorded as Cerea's (ADR 0156). */
		owner: { userId: ObjectId; deviceId: string };
		workspaceId: string;
		title: string;
		/** The agent of a new session; absent, the computer's default. */
		backend?: string;
		modeId?: string;
		modelId?: string;
		existing?: Session;
		/** No mode means the engine's own, not `plan`. */
		engineDefault?: boolean;
	}
): Promise<Session> {
	if (input.existing) {
		let session = input.existing;
		if (input.modeId && session.modeId !== input.modeId) {
			session = (await link.sessionSetMode({ sessionId: session.id, modeId: input.modeId }))
				.session;
		}
		return session;
	}
	const { session } = await link.sessionCreate({
		workspaceId: input.workspaceId,
		title: input.title,
		...(input.backend ? { backend: input.backend } : {}),
		...(input.modeId || !input.engineDefault ? { modeId: input.modeId ?? "plan" } : {}),
		...(input.modelId ? { modelId: input.modelId } : {}),
	});
	await forgetEarlierSession(input.owner.userId, input.owner.deviceId, session.id);
	await recordSessionCreated({ ...input.owner, sessionId: session.id });
	return session;
}

/**
 * The session on the model that was chosen for it, or an error: it must not get a prompt then. Vibe
 * and goose set the model after the create, and galopin only logs a failure there, so the session
 * would work on the engine's own model. Asked again, the failure is an answer.
 */
export async function ensureModel(
	link: MachineLink,
	session: Session,
	modelId: string | undefined
): Promise<Session> {
	if (!modelId || session.modelId === modelId) return session;
	return (await link.sessionSetModel({ sessionId: session.id, modelId })).session;
}

/**
 * Set the session's Plan / Ask / Auto / Allow step when it differs (ADR 0109 amendment). Auto is
 * the word `allow` plus the user's per-class map (`autoClasses`, from `autoClassesFor`); Allow is
 * the same word with none. A machine that predates the selector starts every session on Ask: only
 * that word can be left unset. Anything looser must not run, so the error propagates.
 */
export async function applyPermissionWord(
	link: MachineLink,
	session: Session,
	step: PermissionStep,
	autoClasses?: AutoClasses
): Promise<void> {
	const wire = stepToWire(step, autoClasses);
	const { mode } = wire;
	const map = wire.autoClasses ? link.autoClassesOnWire(wire.autoClasses) : undefined;
	if (step === "auto" && !map) throw new Error("Auto needs the user's per-class map.");
	if (
		session.permissionMode === mode &&
		JSON.stringify(session.autoClasses ?? null) === JSON.stringify(map ?? null)
	) {
		return;
	}
	try {
		await link.sessionSetPermissionMode({
			sessionId: session.id,
			mode,
			...(map ? { autoClasses: map } : {}),
		});
	} catch (err) {
		const unsupported = err instanceof OpError && err.code === "unsupported";
		if (!(unsupported && step === "ask")) throw err;
	}
}

/**
 * Plan must only read, on every engine. A session that did not take the `plan` mode it was asked
 * for has no plan agent, so it is held on Deny, whatever step the caller had in mind. A newer
 * galopin says Deny itself; an older one ignores the word, and Cerea sets it here.
 */
export function planHeld(session: Pick<Session, "modeId">, askedMode: string | undefined): boolean {
	return askedMode === "plan" && session.modeId !== "plan";
}

/** Holds such a session on Deny. Throws when that cannot be set: then nothing may be sent to it. */
export async function holdPlan(
	link: MachineLink,
	session: Session,
	askedMode: string | undefined
): Promise<Session> {
	if (!planHeld(session, askedMode)) return session;
	await applyPermissionWord(link, session, "deny");
	return { ...session, permissionMode: "deny", autoClasses: undefined };
}

/** Who is sending a prompt, and what kind of sender it is (ADR 0156). */
export interface PromptSender {
	userId: ObjectId;
	deviceId: string;
	source: PromptSource;
}

/** Send the prompt (a fresh client message id each time), recording its origin first. */
export async function sendPrompt(
	link: MachineLink,
	sessionId: string,
	text: string,
	sender: PromptSender
) {
	const clientMessageId = randomUUID();
	await recordPromptOrigin(
		{ userId: sender.userId, deviceId: sender.deviceId, sessionId },
		clientMessageId,
		sender.source
	);
	await link.sessionPrompt({ sessionId, text, clientMessageId });
}

/**
 * The chat's start: create the session, make sure of its model, set its word, send the prompt. Each
 * failure is tagged with its step (`AgentStepError`) so the caller can say what could not be done.
 */
export async function startAgentSession(
	link: MachineLink,
	input: {
		workspaceId: string;
		title: string;
		backend?: string;
		modeId?: string;
		modelId?: string;
		permissionMode: PermissionStep;
		/** The user's map, when `permissionMode` is "auto". */
		autoClasses?: AutoClasses;
		prompt: string;
		/** Who is sending it: recorded with the prompt's message id (ADR 0156). */
		sender: PromptSender;
		/** Runs once the session exists and before the prompt goes (the project's connector default). */
		afterCreate?: (session: Session) => Promise<void>;
	}
): Promise<Session> {
	let session: Session;
	try {
		session = await createOrReuseSession(link, {
			...input,
			owner: { userId: input.sender.userId, deviceId: input.sender.deviceId },
		});
	} catch (err) {
		throw new AgentStepError("create", err);
	}
	try {
		session = await ensureModel(link, session, input.modelId);
	} catch (err) {
		throw new AgentStepError("model", err, session.id);
	}
	try {
		// No mode means Plan here, as in `createOrReuseSession`.
		const step = planHeld(session, input.modeId ?? "plan") ? "deny" : input.permissionMode;
		await applyPermissionWord(link, session, step, input.autoClasses);
	} catch (err) {
		throw new AgentStepError("permission", err, session.id);
	}
	try {
		await input.afterCreate?.(session);
	} catch (err) {
		// Best effort: a connector default that cannot be applied must not lose the session.
		logger.warn({ err: String(err) }, "agent start: afterCreate failed");
	}
	try {
		await sendPrompt(link, session.id, input.prompt, input.sender);
	} catch (err) {
		throw new AgentStepError("prompt", err, session.id);
	}
	return session;
}
