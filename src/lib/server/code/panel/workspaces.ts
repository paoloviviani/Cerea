/** What the two routes that archive a workspace share. */
import { refreshAgentFeed } from "#lib/server/code/agentFeed.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { callOp, opRefusal } from "./errors.ts";
import { refuse } from "./refusal.ts";

export async function archiveWorkspace(
	link: MachineLink,
	workspaceId: string,
	{ removeWorktree, force }: { removeWorktree?: boolean; force?: boolean }
): Promise<void> {
	await callOp(async () => {
		try {
			await link.workspaceArchive({
				workspaceId,
				...(removeWorktree ? { removeWorktree: true } : {}),
				...(force ? { force: true } : {}),
			});
		} catch (err) {
			// git refuses to remove a worktree with changes or new files and names the option that
			// would go ahead; the option is not translated, whatever language git speaks there.
			if (
				removeWorktree &&
				!force &&
				err instanceof OpError &&
				err.code === "backend" &&
				err.message.includes("--force")
			) {
				const { status, message } = opRefusal(err);
				refuse(status, "worktree_has_changes", message, {
					detail:
						"The worktree has changes or new files that are not committed. Send `force` to remove it with them. Files git ignores, such as `.env`, are not counted: removing the worktree always deletes them.",
				});
			}
			throw err;
		}
	});
	// Its sessions went with it, and the computer sends no event for that.
	refreshAgentFeed(link.deviceId);
}
