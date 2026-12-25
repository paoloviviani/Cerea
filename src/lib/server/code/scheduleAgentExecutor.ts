/**
 * The "agent" executor for scheduled actions: a prompt sent to a coding
 * session on one of the person's paired machines, through the same
 * `MachineLink` ops the /code panel itself uses (`session.create`,
 * `session.setPermissionMode`, `session.prompt`).
 *
 * **Target** (stored, validated by `validateTarget`):
 * `{ deviceId, workspaceId, sessionMode: "new" | "existing", sessionId?,
 *    modeId?, modelId?, permissionMode, labels }`.
 * A device is the caller's own paired machine (any other id is refused as if
 * it did not exist). `labels` are the names shown in lists ("machine ›
 * workspace › session") so a list needs no live machine.
 *
 * **What a run does.** Revoked machine: the schedule is switched off.
 * Offline: `missed-offline`, nothing queued (the machine owns its sessions
 * and there is nowhere to queue). Then the workspace must still exist, else
 * `failed` with that reason. If the session the last run used (or the pinned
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
 * **Permissions.** The word is applied to the run's session and the machine's
 * ceiling still caps it (galopin composes the ceiling last, PROTOCOL.md
 * §6). Unattended on Ask, a run stalls on its first approval card, which
 * surfaces in the Needs-you inbox. For an existing session the word is
 * **set on that session** and stays after the run: it is the same session.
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
	ownedDevice,
	sendPrompt,
	workspaceNameOn,
} from "#lib/server/code/agentSessions.ts";
import { promptIsPersons, promptWriterOf } from "#lib/server/schedules/promptAuthor.ts";
import { noteLine, runStamp, scheduledRunHeader } from "#lib/server/schedules/runHeader.ts";
import { registerExecutor, type ExecutorOutcome } from "#lib/server/schedules/executors.ts";
import { OpError, type Session } from "#lib/types/machineProtocol.ts";
import type { Schedule } from "#lib/types/Schedule.ts";
import { isListingIncomplete } from "#lib/server/code/sessionRemoval.ts";
import { ownerFilterValue, userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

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
		modeId: z.string().min(1).max(64).optional(),
		modelId: z.string().min(1).max(256).optional(),
		permissionMode: z.enum(["deny", "ask", "allow"]),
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
	modeId?: string;
	modelId?: string;
	permissionMode: "deny" | "ask" | "allow";
	labels: { machine: string; workspace: string; session?: string };
};

export function parseTarget(target: unknown): AgentTarget | null {
	const parsed = targetSchema.safeParse(target);
	if (!parsed.success) return null;
	const t = parsed.data;
	return {
		deviceId: t.deviceId,
		workspaceId: t.workspaceId,
		sessionMode: t.sessionMode,
		...(t.sessionId ? { sessionId: t.sessionId } : {}),
		...(t.modeId ? { modeId: t.modeId } : {}),
		...(t.modelId ? { modelId: t.modelId } : {}),
		permissionMode: t.permissionMode,
		labels: {
			machine: t.labels?.machine ?? "",
			workspace: t.labels?.workspace ?? "",
			...(t.labels?.session ? { session: t.labels.session } : {}),
		},
	};
}

export { runStamp };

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

registerExecutor({
	kind: "agent",
	available: () => codeAgentsEnabled(),

	async validateTarget(input, { userId }) {
		const target = parseTarget(input);
		if (!target) {
			return {
				ok: false,
				error:
					"Choose a machine and workspace, a session (or a new one each run) and a permission mode.",
			};
		}
		// An offline machine can be chosen: it cannot be asked, so its names are
		// taken as given and a model it cannot confirm now is kept (the run checks
		// it again when it drives it); the run is recorded missed-offline if it is
		// still away. A machine that answers still refuses policy or an unoffered id.
		const online = isMachineOnline(target.deviceId);
		const checked = await checkOwnedTarget(userId, target, { allowUnreachable: true });
		if (!checked.ok) return checked;
		const { device } = checked;
		target.labels.machine = device.name;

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
					return {
						status: "skipped-still-running",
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
					};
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

		let session: Session;
		try {
			session = await createOrReuseSession(link, {
				owner: { userId, deviceId: target.deviceId },
				workspaceId: target.workspaceId,
				title: sessionTitle(schedule, now),
				modeId: target.modeId,
				modelId: target.modelId,
				...(target.sessionMode === "existing" && existing ? { existing } : {}),
			});
		} catch (err) {
			return failedFrom(err, "creating the session");
		}

		const result = {
			type: "agent-session",
			ids: { deviceId: target.deviceId, workspaceId: target.workspaceId, sessionId: session.id },
			label: session.title,
		};
		try {
			// A schedule's "allow" keeps meaning Auto (ADR 0109): an unattended run is still routed to
			// the owner's reviewer or to them, never silently hands off.
			await applyPermissionWord(
				link,
				session,
				target.permissionMode === "allow" ? "auto" : target.permissionMode,
				target.permissionMode === "allow" ? await autoClassesFor(userId) : undefined
			);
		} catch (err) {
			return { ...failedFrom(err, "setting the permission mode"), result };
		}
		try {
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
					canCheckAgain: device.backends?.some((b) => b.capabilities.scheduleAgain) ?? false,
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
			const outcome = failedFrom(err, "sending the prompt");
			return { ...outcome, result };
		}
		const word =
			target.permissionMode === "ask"
				? "Ask"
				: target.permissionMode === "allow"
					? "Allow"
					: "Deny";
		return {
			status: "sent",
			result,
			detail: `Sent to "${session.title}" with ${word} permissions.`,
		};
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
