/**
 * What the file explorer's read routes do before anything else: the deployment switch, the
 * machine's own `files` policy (a refusal is audited), and the path's length.
 */
import type {
	filesDownload,
	filesFind,
	filesGrep,
	filesList,
	filesRaw,
	filesStat,
	filesStatus,
	filesContent,
} from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { codeFilesEnabled } from "#lib/server/codeEnabled.ts";
import { refuse } from "./refusal.ts";
import type { CodeContext } from "./route.ts";

type FilesEndpoint =
	| typeof filesList
	| typeof filesStat
	| typeof filesContent
	| typeof filesRaw
	| typeof filesStatus
	| typeof filesDownload
	| typeof filesFind
	| typeof filesGrep;

export async function filesGate<E extends FilesEndpoint>(
	ctx: CodeContext<E>
): Promise<{ workspaceId: string; relPath: string }> {
	if (!codeFilesEnabled()) refuse(404, "not_found", "The file explorer is not turned on here.");
	const workspaceId = ctx.params.id;
	if (ctx.device.policy?.files === "off") {
		await recordCodeAudit(ctx.event, {
			action: "files.refused",
			deviceId: ctx.deviceId,
			workspaceId,
		});
		refuse(
			403,
			"refused_by_computer",
			"This machine was enrolled with --no-files: re-enroll without it to browse files here."
		);
	}
	const { path } = (ctx as CodeContext<typeof filesStat>).query(["path"]);
	return { workspaceId, relPath: path };
}
