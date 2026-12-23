/**
 * The gates the file, git and terminal routes share: the deployment switch, the machine's own
 * policy and its capability, each refusal audited. galopin enforces its policy again on its side.
 */
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import {
	codeFileWriteEnabled,
	codeFilesEnabled,
	codeTerminalEnabled,
} from "#lib/server/codeEnabled.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { refuse } from "./refusal.ts";

/** The exact fix text for a machine that vetoes terminals — carried on the
 * disabled Terminal tab (ADR 0090 §2.3). */
export const TERMINAL_VETO_NOTE =
	"This computer was enrolled with terminals off. Re-enroll it (terminals are on by default) to use them here.";

/**
 * The terminal's double veto (ADR 0090 §6.1): the deployment switch first
 * (404, "not enabled here" — matches `codeFilesEnabled`'s own 404 shape),
 * then the machine's own policy (403, the exact re-enroll fix, audited as a
 * refusal). Checked before every terminal.* op this route forwards; galopin
 * enforces the policy again on its side regardless.
 */
export async function requireTerminalAllowed(
	event: Parameters<typeof recordCodeAudit>[0],
	device: CodeDevice,
	deviceId: string,
	scope: { workspaceId?: string; terminalId?: string } = {}
): Promise<void> {
	if (!codeTerminalEnabled()) {
		refuse(404, "not_found", "The terminal is not turned on here.");
	}
	if (device.policy?.terminal !== "allowed") {
		await recordCodeAudit(event, { action: "terminal.refused", deviceId, ...scope });
		refuse(403, "refused_by_computer", TERMINAL_VETO_NOTE);
	}
}

/** What the search routes answer for a galopin that predates `fileSearch`. */
export const SEARCH_UNSUPPORTED =
	"galopin on this computer cannot search files yet: update it to search files here.";

export const FILE_WRITE_VETO_NOTE =
	"Saving files is off on this machine: run `galopin policy set --allow-file-write` on it (or re-enroll without --no-file-write) to save files here.";

/**
 * Saving a file (PROTOCOL.md §9.3 `files.write`) is live only when all three
 * hold: the deployment switch (`CODE_FILE_WRITE_ENABLED`, on with the
 * explorer unless set to `false`: 404 like the explorer's own), this galopin
 * implementing it (`hello.machine.capabilities.fileWrite`), and the machine's
 * policy (`fileWrite`, allowed unless `--no-file-write`). The
 * last two answer 403 with the fix and are audited as refusals; galopin
 * checks its policy again on its side.
 */
export async function requireFileWriteAllowed(
	event: Parameters<typeof recordCodeAudit>[0],
	device: CodeDevice,
	deviceId: string,
	workspaceId: string
): Promise<void> {
	if (!codeFilesEnabled()) refuse(404, "not_found", "The file explorer is not turned on here.");
	if (!codeFileWriteEnabled()) refuse(404, "not_found", "Saving files is not turned on here.");
	if (device.policy?.files === "off") {
		await recordCodeAudit(event, { action: "files.write.refused", deviceId, workspaceId });
		refuse(
			403,
			"refused_by_computer",
			"This machine was enrolled with --no-files: re-enroll it without that flag to save files here."
		);
	}
	if (device.machine?.capabilities.fileWrite !== true) {
		await recordCodeAudit(event, { action: "files.write.refused", deviceId, workspaceId });
		refuse(
			403,
			"not_supported_by_computer",
			"galopin on this computer cannot save files yet: update it to save files here."
		);
	}
	if (device.policy?.fileWrite !== "allowed") {
		await recordCodeAudit(event, { action: "files.write.refused", deviceId, workspaceId });
		refuse(403, "refused_by_computer", FILE_WRITE_VETO_NOTE);
	}
}

/**
 * The git panel (PROTOCOL.md §9.3 `git.*`, ADR 0135) is live only when the
 * explorer is on, the machine's `files` policy is on and this galopin has the
 * `git` capability; the writes (stage, unstage, commit, branch create and
 * switch) are also behind the save gates (deployment switch, `fileWrite`
 * capability and policy), because they change the repository the same way a
 * save changes a file. Refusals answer 403 with the fix and are audited.
 */
export async function requireGitAllowed(
	event: Parameters<typeof recordCodeAudit>[0],
	device: CodeDevice,
	deviceId: string,
	workspaceId: string,
	write: boolean
): Promise<void> {
	if (write) await requireFileWriteAllowed(event, device, deviceId, workspaceId);
	else {
		if (!codeFilesEnabled()) refuse(404, "not_found", "The file explorer is not turned on here.");
		if (device.policy?.files === "off") {
			refuse(
				403,
				"refused_by_computer",
				"This machine was enrolled with --no-files: re-enroll it without that flag to use git here."
			);
		}
	}
	if (device.machine?.capabilities.git !== true) {
		await recordCodeAudit(event, { action: "git.refused", deviceId, workspaceId });
		refuse(
			403,
			"not_supported_by_computer",
			"galopin on this computer cannot show git yet: update it to use git here."
		);
	}
}
