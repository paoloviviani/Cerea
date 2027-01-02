/**
 * The "agent" executor for scheduled actions: a prompt sent to a coding
 * session on one of the person's paired machines, through the same
 * `MachineLink` ops the /code panel itself uses (`session.create`,
 * `session.setPermissionMode`, `session.prompt`).
 *
 * **Target** (stored, validated by `validateTarget`):
 * `{ deviceId, workspaceId, sessionMode: "new" | "existing", sessionId?,
 *    backend?, modeId?, modelId?, permissionMode, step?, labels }`. `backend` is the agent of each
 * new session; a fixed session keeps its own. It is always stored: a target saved without one gets
 * the computer's default of that moment, so a later change of default moves no schedule. Only a row
 * from before may have none (`machines.ts` fills it in when the default changes): on a computer
 * with several agents and no stored mode either, it runs on Plan.
 * A device is the caller's own paired machine (any other id is refused as if
 * it did not exist). `labels` are the names shown in lists ("machine ›
 * workspace › session") so a list needs no live machine.
 *
 * **What a run does.** Revoked machine: the schedule is switched off.
 * Offline: `missed-offline`, nothing queued (the machine owns its sessions
 * and there is nowhere to queue). Then the workspace must still exist, else
 * `failed` with that reason; so must the agent of a new session, which is waited
 * for up to a minute while the computer says it is starting. If the session the last run used (or the pinned
 * one) is still working or waiting on an approval: `skipped-still-running`.
 * Otherwise a new session is created (titled "<name> · <YYYY-MM-DD HH:mm>"
 * in the schedule's zone) or the pinned one is reused, its mode, model and
 * Deny / Ask / Allow word are set, and the prompt is sent.
 *
 * **Coordination.** A run's find, read, message and start-a-session calls follow
 * the session's word and, on Auto, the Agents row (Resources, Agents) like every
 * other session. The schedule has no coordination options any more: the stored
 * `canMessage` / `canSpawn` of an older schedule are read and ignored, and
 * nothing calls `session.grantCoordination`.
 *
 * **Permissions.** The stored `permissionMode` "allow" means Auto. `step` says
 * what that word cannot: "allow" is Allow, "session" (an existing session only)
 * leaves the session on its own step. It is a field of its own so that an older
 * Cerea or app still reads the row. The word is applied to the run's session and
 * the machine's ceiling still caps it (galopin composes the ceiling last,
 * PROTOCOL.md §6). Unattended on Ask, a run stalls on its first approval card,
 * which surfaces in the Needs-you inbox. On an existing session what the run
 * changes is put back when it ends (`scheduleStepRestore.ts`).
 *
 * **Billing.** The machine pays with its own credential; Cerea only sends the
 * prompt.
 */

import { isConnectorsDevice } from "#lib/server/code/deviceMode.ts";
import { autoClassesFor } from "#lib/server/agentReview.ts";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { codeAgentsEnabled } from "#lib/server/codeEnabled.ts";
import { isMachineOnline, MachineLink } from "#lib/server/code/machines.ts";
import {
	applyPermissionWord,
	busyReason,
	checkOwnedTarget,
	createOrReuseSession,
	ensureModel,
	ownedDevice,
	sendPrompt,
	workspaceNameOn,
} from "#lib/server/code/agentSessions.ts";
import { promptIsPersons, promptWriterOf } from "#lib/server/schedules/promptAuthor.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { noteLine, runStamp, scheduledRunHeader } from "#lib/server/schedules/runHeader.ts";
import { registerExecutor, type ExecutorOutcome } from "#lib/server/schedules/executors.ts";
import {
	holdSessionStep,
	permissionOf,
	restoreDueSteps,
	SessionBusy,
	SessionNotReady,
	setPermission,
	stepIn,
	type SessionHold,
} from "#lib/server/code/scheduleStepRestore.ts";
import {
	agentsListResultSchema,
	OpError,
	type PermissionStep,
	type Session,
} from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import type { Schedule } from "#lib/types/Schedule.ts";
import { isListingIncomplete } from "#lib/server/code/sessionRemoval.ts";
import { ownerFilterValue, userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { safeSlice } from "#lib/utils/cutText.ts";
import { hasCustomAgents, isStepMode } from "#lib/utils/engineModes.ts";
import { backendOf, engineOf } from "#lib/utils/computerAgents.ts";
import { engineLabel } from "#lib/utils/engineLabel.ts";

/** Cut, not refused: these are names of chats and folders, and a long one must not stop a schedule. */
const label = z
	.string()
	.trim()
	.transform((name) => [...name].slice(0, 160).join(""));

const targetSchema = z
	.object({
		deviceId: z.string().min(1).max(64),
		workspaceId: z.string().min(1).max(256),
		sessionMode: z.enum(["new", "existing"]),
		sessionId: z.string().min(1).max(256).optional(),
		backend: z.string().min(1).max(256).optional(),
		modeId: z.string().min(1).max(64).optional(),
		modelId: z.string().min(1).max(256).optional(),
		permissionMode: z.enum(["deny", "ask", "allow"]),
		step: z.enum(["allow", "session"]).optional(),
		canMessage: z.boolean().optional(),
		canSpawn: z.boolean().optional(),
		labels: z
			.object({ machine: label.optional(), workspace: label.optional(), session: label.optional() })
			.optional(),
	})
	.refine((t) => (t.sessionMode === "existing") === Boolean(t.sessionId), {
		message: "Choose a session, or a new session each run.",
	});

export type AgentTarget = {
	deviceId: string;
	workspaceId: string;
	sessionMode: "new" | "existing";
	sessionId?: string;
	backend?: string;
	modeId?: string;
	modelId?: string;
	permissionMode: "deny" | "ask" | "allow";
	step?: "allow" | "session";
	labels: { machine: string; workspace: string; session?: string };
};

export function parseTarget(target: unknown): AgentTarget | null {
	const parsed = targetSchema.safeParse(target);
	if (!parsed.success) return null;
	const t = parsed.data;
	// `step` only counts beside the word that goes with it: "allow" with allow, "session" with ask.
	const word = t.step === "allow" ? "allow" : "ask";
	let step = t.permissionMode === word ? t.step : undefined;
	if (step === "session" && t.sessionMode !== "existing") step = undefined;
	// On the session's own step it keeps its own mode too; a user's own agent mode stays.
	const modeId = step === "session" && t.modeId && isStepMode(t.modeId) ? undefined : t.modeId;
	// Plan only reads: one choice, though old rows and older apps may store another step.
	const plan = modeId === "plan";
	if (plan && step === "allow") step = undefined;
	return {
		deviceId: t.deviceId,
		workspaceId: t.workspaceId,
		sessionMode: t.sessionMode,
		...(t.sessionId ? { sessionId: t.sessionId } : {}),
		...(t.backend && t.sessionMode === "new" ? { backend: t.backend } : {}),
		...(modeId ? { modeId } : {}),
		...(t.modelId ? { modelId: t.modelId } : {}),
		permissionMode: plan ? "deny" : t.permissionMode,
		...(step ? { step } : {}),
		labels: {
			machine: t.labels?.machine ?? "",
			workspace: t.labels?.workspace ?? "",
			...(t.labels?.session ? { session: t.labels.session } : {}),
		},
	};
}

const stillRunning = (target: AgentTarget, session: Session, busy: string) => ({
	status: "skipped-still-running" as const,
	detail: `"${session.title}" ${busy}.`,
	result: {
		type: "agent-session",
		ids: {
			deviceId: target.deviceId,
			workspaceId: target.workspaceId,
			sessionId: session.id,
		},
		label: session.title,
	},
});

export { runStamp };

/** How long a run waits for an agent that is starting. Mutable so a spec can keep it short. */
export const agentStartTiming = { waitMs: 60_000, pollMs: 3_000 };

/**
 * Whether the computer runs the agent `wanted` names, waiting while it says that agent is
 * starting (and then for the hello that shows it). `why`: the computer's own sentence, or that it
 * was still starting.
 */
async function waitForAgent(
	userId: ObjectId,
	link: MachineLink,
	device: CodeDevice,
	wanted: string
): Promise<{ running: true; device: CodeDevice } | { running: false; why?: string }> {
	const until = Date.now() + agentStartTiming.waitMs;
	const engine = engineOf({ id: wanted });
	let current = device;
	for (;;) {
		const several = current.machine?.capabilities?.agents === true;
		// With nothing known of what runs, the create answers for itself.
		if (current.backends?.some((b) => b.id === wanted) || (!current.backends?.length && !several)) {
			return { running: true, device: current };
		}
		if (!several) return { running: false };
		let state: string | undefined;
		let detail: string | undefined;
		try {
			const listed = agentsListResultSchema.parse(await link.agentsList()).agents ?? [];
			const agent = listed.find((a) => a.engine === engine);
			state = agent?.state;
			detail = agent?.detail ?? undefined;
		} catch (err) {
			// It connects again once an agent has started: asked again.
			if (!(err instanceof OpError && err.code === "unavailable")) return { running: false };
			state = "starting";
		}
		if (state !== "starting" && state !== "ready") return { running: false, why: detail };
		if (Date.now() >= until) {
			return { running: false, why: detail ?? "It was still starting." };
		}
		await new Promise((resolve) => setTimeout(resolve, agentStartTiming.pollMs));
		current = (await ownedDevice(userId, current._id.toHexString())) ?? current;
	}
}

function sessionTitle(schedule: Schedule, at: Date): string {
	return safeSlice(`${schedule.name} · ${runStamp(at, schedule.timezone)}`, 0, 120);
}

function failedFrom(err: unknown, what: string): ExecutorOutcome {
	if (err instanceof OpError) {
		if (err.code === "unavailable") {
			return { status: "missed-offline", detail: `The computer went offline while ${what}.` };
		}
		return { status: "failed", detail: `${what}: ${err.message}` };
	}
	return {
		status: "failed",
		detail: `${what}: ${err instanceof Error ? err.message : String(err)}`,
	};
}

const STEP_WORDS = {
	deny: "Plan",
	ask: "Ask",
	auto: "Auto",
	allow: "Allow",
	session: "the session's own",
} as const;

registerExecutor({
	kind: "agent",
	available: () => codeAgentsEnabled(),
	sweep: (now) => restoreDueSteps(now),

	async validateTarget(input, { userId, current }) {
		const target = parseTarget(input);
		if (!target) {
			return {
				ok: false,
				error:
					"Choose a machine and workspace, a session (or a new one each run) and a permission mode.",
			};
		}
		const given = input as { step?: unknown; permissionMode?: unknown } | null;
		if (
			given?.step === "session" &&
			given.permissionMode === "ask" &&
			target.sessionMode !== "existing"
		) {
			return { ok: false, error: "Only a chosen session has a permission setting of its own." };
		}
		// An offline machine can be chosen: it cannot be asked, so its names are
		// taken as given and a model it cannot confirm now is kept (the run checks
		// it again when it drives it); the run is recorded missed-offline if it is
		// still away. A machine that answers still refuses policy or an unoffered id.
		const online = isMachineOnline(target.deviceId);
		// Saved without an agent: the one it had on this computer stays, else (below) the default.
		const before = current ? parseTarget(current) : null;
		if (
			target.sessionMode === "new" &&
			!target.backend &&
			before?.backend &&
			before.deviceId === target.deviceId
		) {
			target.backend = before.backend;
		}
		// A fixed session's model is asked of that session's own agent.
		const pinned =
			online && target.modelId && target.sessionId
				? await new MachineLink(target.deviceId)
						.sessionGet({ sessionId: target.sessionId })
						.then(({ session }) => session.backend)
						.catch(() => undefined)
				: undefined;
		const checked = await checkOwnedTarget(
			userId,
			{ ...target, ...(pinned ? { backend: pinned } : {}) },
			{ allowUnreachable: true }
		);
		if (!checked.ok) return checked;
		const { device } = checked;
		target.labels.machine = device.name;
		if (target.sessionMode === "new" && !target.backend && device.backends?.[0]) {
			target.backend = device.backends[0].id;
		}
		if (
			online &&
			target.backend &&
			device.backends?.length &&
			!device.backends.some((b) => b.id === target.backend)
		) {
			return { ok: false, error: "That agent is not running on this computer." };
		}

		if (online) {
			const link = new MachineLink(target.deviceId);
			try {
				const workspaceName = await workspaceNameOn(link, target.workspaceId);
				if (workspaceName === null) {
					return { ok: false, error: "That workspace is not on this computer." };
				}
				target.labels.workspace = workspaceName;
				if (target.sessionMode === "existing" && target.sessionId) {
					const { session } = await link.sessionGet({ sessionId: target.sessionId });
					if (session.workspaceId !== target.workspaceId || session.parentId) {
						return { ok: false, error: "That session is not a session of this workspace." };
					}
					target.labels.session = session.title;
				}
			} catch (err) {
				if (err instanceof OpError && err.code === "not_found") {
					return { ok: false, error: "That session is not on this computer." };
				}
				if (!(err instanceof OpError && err.code === "unavailable")) {
					return { ok: false, error: err instanceof Error ? err.message : "The machine refused." };
				}
			}
		}
		if (target.sessionMode === "new") delete target.labels.session;
		return { ok: true, target };
	},

	async describeTarget(stored) {
		const target = parseTarget(stored);
		if (!target) return "";
		const session =
			target.sessionMode === "new" ? "new session" : (target.labels.session ?? "session");
		return [
			target.labels.machine || "machine",
			target.labels.workspace || "workspace",
			session,
		].join(" › ");
	},

	async run({ schedule, now, previousRun, trigger, note }) {
		const target = parseTarget(schedule.target);
		if (!target) return { status: "failed", detail: "The schedule's target is not valid." };

		const userId = await userIdOfOwner(schedule.userId);
		if (!userId) {
			return {
				status: "failed",
				detail: "The account no longer exists.",
				disable: "The account no longer exists, so the schedule was switched off.",
			};
		}
		const device = await ownedDevice(userId, target.deviceId);
		if (device?.status === "paired" && device.agentsOffAt) {
			return {
				status: "failed",
				detail: "The computer is no longer used for agents.",
				disable: AGENTS_OFF_SCHEDULE_REASON,
			};
		}
		if (!device || device.status !== "paired" || isConnectorsDevice(device)) {
			return {
				status: "failed",
				detail: "The machine has been revoked or removed.",
				disable: "This machine was revoked or removed, so the schedule was switched off.",
			};
		}
		if (!isMachineOnline(target.deviceId)) {
			return { status: "missed-offline", detail: `${device.name} was offline.` };
		}
		const link = new MachineLink(target.deviceId);
		const where = target.labels.workspace || "the workspace";

		try {
			const { workspaces } = await link.workspaceList();
			if (!workspaces.some((w) => w.id === target.workspaceId)) {
				return {
					status: "failed",
					detail: `The workspace "${where}" no longer exists on ${device.name}.`,
				};
			}
		} catch (err) {
			return failedFrom(err, "listing the machine's workspaces");
		}

		// A stored mode and model are one agent's own: they are never sent to another.
		const wanted = target.sessionMode === "new" ? target.backend : undefined;
		let machine: CodeDevice = device;
		if (wanted) {
			const found = await waitForAgent(userId, link, device, wanted);
			if (!found.running) {
				if (!isMachineOnline(target.deviceId)) {
					return {
						status: "missed-offline",
						detail: `${device.name} went offline while its agent was waited for.`,
					};
				}
				return {
					status: "failed",
					detail: `The agent of this schedule (${engineLabel(wanted) ?? wanted}) is not running on ${device.name}.${found.why ? ` ${found.why}` : ""}`,
				};
			}
			machine = found.device;
		}

		// Overlap: the session this run would use (the pinned one, or the one the
		// last run created) is still going.
		let existing: Session | null = null;
		const candidateId =
			target.sessionMode === "existing" ? target.sessionId : previousRun?.result?.ids.sessionId;
		if (candidateId) {
			try {
				const { session } = await link.sessionGet({ sessionId: candidateId });
				if (target.sessionMode === "existing") existing = session;
				const busy = busyReason(session);
				if (busy) {
					return stillRunning(target, session, busy);
				}
			} catch (err) {
				const unchecked = isListingIncomplete(err);
				if (unchecked || (err instanceof OpError && err.code === "not_found")) {
					// A pinned session that is gone is the person's to fix; a previous
					// run's session that is gone, or that the computer cannot look up (it
					// is not tracked, so it is not running), leaves nothing to wait for.
					if (target.sessionMode === "existing") {
						const name = `The session "${target.labels.session ?? candidateId}"`;
						return {
							status: "failed",
							detail: unchecked
								? `${name} could not be checked: the computer could not list all its sessions.`
								: `${name} no longer exists.`,
						};
					}
				} else {
					return failedFrom(err, "checking the previous session");
				}
			}
		}

		// Which agent such a row meant is not known: it only reads.
		const unpinned =
			target.sessionMode === "new" &&
			!target.backend &&
			!target.modeId &&
			(machine.backends?.length ?? 0) > 1;

		// Only opencode has a plan agent to default to. Elsewhere a schedule with no stored mode
		// runs on its step: the editor offered no mode and said nothing about reading only.
		const agent = backendOf(machine, existing?.backend ?? target.backend);
		const engineDefault = !hasCustomAgents(agent?.id);
		// A new opencode session with no stored mode starts on Plan; a reused one keeps its own.
		const asked = target.modeId ?? (existing || engineDefault ? undefined : "plan");
		// "session": the run neither sets a step nor records one.
		const step: PermissionStep | "session" =
			asked === "plan" || unpinned
				? "deny"
				: (target.step ?? (target.permissionMode === "allow" ? "auto" : target.permissionMode));

		// Cerea's evidence that the user put this session on this step (`code/relay/policy.ts`). Not
		// for a step or a prompt someone else wrote into the schedule: the user did not choose that run.
		const audits =
			step !== "session" && schedule.permissionWrittenBy === "person" && promptIsPersons(schedule);
		// A reused session is held from here until its prompt has gone (`scheduleStepRestore.ts`).
		let hold: SessionHold | null = null;
		if (target.sessionMode === "existing" && existing) {
			try {
				hold = await holdSessionStep({
					link,
					userId,
					deviceId: target.deviceId,
					scheduleId: schedule._id.toString(),
					sessionId: existing.id,
					step: step === "session" ? null : step,
					modeId: target.modeId,
					audits,
				});
				existing = hold.session;
			} catch (err) {
				if (err instanceof SessionBusy) {
					return stillRunning(target, err.session, err.reason);
				}
				if (err instanceof SessionNotReady) return { status: "failed", detail: err.message };
				return failedFrom(err, "reading the session's permission setting");
			}
		}
		/** A run the user's own choice stopped says just that. */
		const stopped = (err: unknown, doing: string) =>
			err instanceof SessionNotReady
				? { status: "failed" as const, detail: err.message }
				: failedFrom(err, doing);
		try {
			let session: Session;
			try {
				await hold?.check();
				session = await createOrReuseSession(link, {
					owner: { userId, deviceId: target.deviceId },
					workspaceId: target.workspaceId,
					title: sessionTitle(schedule, now),
					backend: target.backend,
					modeId: target.modeId,
					modelId: target.modelId,
					engineDefault,
					...(target.sessionMode === "existing" && existing ? { existing } : {}),
				});
			} catch (err) {
				await hold?.failed();
				return stopped(err, "creating the session");
			}

			const result = {
				type: "agent-session",
				ids: { deviceId: target.deviceId, workspaceId: target.workspaceId, sessionId: session.id },
				label: session.title,
			};
			try {
				session = await ensureModel(link, session, target.modelId);
			} catch (err) {
				await hold?.failed();
				return { ...failedFrom(err, `setting the model ${target.modelId}`), result };
			}
			try {
				// "allow" with no `step` keeps meaning Auto (ADR 0109): an unattended run is still routed to
				// the owner's reviewer or to them. Only a target that says Allow hands off.
				//
				// A change of mode can move the step (galopin lifts Plan to Ask), so it is read again.
				const held = hold ? (await link.sessionGet({ sessionId: session.id })).session : session;
				await hold?.check();
				if (step !== "session") {
					await applyPermissionWord(
						link,
						held,
						step,
						step === "auto" ? await autoClassesFor(userId, target.deviceId) : undefined
					);
				} else if (hold && stepIn(permissionOf(held)) !== stepIn(permissionOf(hold.session))) {
					await setPermission(link, held.id, permissionOf(hold.session));
				}
			} catch (err) {
				await hold?.failed();
				return { ...stopped(err, "setting the permission mode"), result };
			}
			await hold?.applied();
			if (audits) {
				await hold?.audited();
				await recordCodeAuditRow(userId, {
					action: "permission.mode",
					deviceId: target.deviceId,
					sessionId: session.id,
					mode: step,
					scheduleId: schedule._id.toString(),
					outcome: "sent",
				});
			}
			try {
				await hold?.check();
				await sendPrompt(
					link,
					session.id,
					// One header line, the prompt untouched, then the previous run's note: a reviewer is
					// shown only the start of a long text, and that must be what was asked.
					`${scheduledRunHeader({
						name: schedule.name,
						recurrence: schedule.recurrence,
						timezone: schedule.timezone,
						previousRunAt: previousRun?.firedAt,
						now,
						extra: trigger === "again",
						// An older galopin has no tool for it.
						canCheckAgain: backendOf(machine, session.backend)?.capabilities.scheduleAgain ?? false,
					})}\n\n${schedule.prompt}${note ? `\n\n${noteLine(note, "agent")}` : ""}`,
					{
						userId,
						deviceId: target.deviceId,
						// The user's own words only when a person wrote the schedule's current prompt (ADR 0156).
						// A note in the text is an agent's, so then the text is not the user's words either.
						source:
							promptIsPersons(schedule) && !note
								? { origin: "schedule" }
								: {
										origin: "schedule-model",
										writer: promptIsPersons(schedule) ? "agent" : promptWriterOf(schedule),
									},
					}
				);
			} catch (err) {
				// A computer that went quiet may have taken the prompt: then the run is left to finish.
				if (!(err instanceof OpError && err.code === "unavailable")) await hold?.failed();
				const outcome = stopped(err, "sending the prompt");
				return { ...outcome, result };
			}
			await hold?.sent();
			return {
				status: "sent",
				result,
				detail: `Sent to "${session.title}" with ${STEP_WORDS[step]} permissions.`,
			};
		} finally {
			await hold?.release();
		}
	},
});

/** Why a schedule of a computer switched off for agents (`agentUse.ts`) is off. */
export const AGENTS_OFF_SCHEDULE_REASON =
	"This computer is no longer used for agents, so the schedule was switched off.";

/**
 * A machine was revoked: switch off every schedule that points at it now,
 * rather than at the next run. The run-time check stays as the backstop.
 */
export async function disableSchedulesForDevice(
	userId: ObjectId | undefined,
	deviceId: string,
	reason = "This machine was revoked, so the schedule was switched off."
): Promise<number> {
	if (!userId) return 0;
	const { modifiedCount } = await collections.schedules.updateMany(
		{
			userId: await ownerFilterValue(userId),
			kind: "agent",
			enabled: true,
			"target.deviceId": deviceId,
		},
		{
			$set: {
				enabled: false,
				nextRunAt: null,
				disabledReason: reason,
				updatedAt: new Date(),
			},
			$unset: { again: "" },
		}
	);
	return modifiedCount;
}
