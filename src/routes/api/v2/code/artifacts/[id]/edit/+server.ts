/**
 * The user's edit of an agent's file, written back to the computer (ADR 0150 item 4), and kept as
 * a `user` version of the artifact. Owner-only.
 *
 * Body `{baseSha256, content, session}`: the digest of the version the edit started from (it must
 * still be the newest and carries the revision that guards the write), the whole file as edited,
 * and the editing session's name (its saves are one version, as in the chat).
 *
 * Answers `{saved: true, artifact}`; `{saved: false, reason: "unchanged"}` when nothing differs; or
 * a refusal with its status: 409 `conflict` (the file changed on the computer, or a newer version
 * exists: never overwritten; `revision` is what is there now), 503 `offline` (the computer is not
 * connected: nothing is queued), 403 `disabled` (writing files is off here), 403 `secret`,
 * 413 `too_large`, 409 `cap`, 422 `unsupported` (also a file that is not UTF-8), 502 `failed`, and
 * 500 `not_recorded` (the computer has the edit, Cerea could not record it: `revision` is what the
 * computer holds). Audited as the explorer's saves are: `files.write` (outcome `ok` or the
 * refusal) and `files.write.refused` for a gate that is closed; never the content.
 */
import { error, json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { codeFileWriteEnabled, codeFilesEnabled } from "#lib/server/codeEnabled.ts";
import { getPairedDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import { getFile } from "#lib/server/transfer/fileRegistry.ts";
import {
	saveAgentEdit,
	toAgentArtifactDto,
	type EditRefusal,
} from "#lib/server/transfer/agentArtifacts.ts";
import { fileSaveBlock } from "#lib/utils/codeFiles.ts";
import { AGENT_COPY_TEXT_MAX } from "#lib/utils/agentCopy.ts";

const bodySchema = z.object({
	baseSha256: z.string().regex(/^[0-9a-f]{64}$/),
	content: z.string(),
	session: z.string().min(1).max(64),
});

/** JSON escaping can grow the text a few times over; more than this is no edit of a text file. */
const MAX_BODY_BYTES = 4 * AGENT_COPY_TEXT_MAX;

const STATUS: Record<EditRefusal, number> = {
	not_found: 404,
	unsupported: 422,
	secret: 403,
	too_large: 413,
	cap: 409,
	disabled: 403,
	offline: 503,
	conflict: 409,
	failed: 502,
	not_recorded: 500,
};

export const POST: RequestHandler = async (event) => {
	const { locals, params, request } = event;
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	if (!ObjectId.isValid(params.id)) error(404, "No such artifact.");
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
		return json({ saved: false, reason: "too_large" }, { status: 413 });
	}
	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Expected the edited file.");
	const body = parsed.data;

	const fileId = new ObjectId(params.id);
	const file = await getFile(locals.user._id, fileId);
	if (!file || file.scope.kind !== "agentSession") error(404, "No such artifact.");
	const deviceId = file.scope.deviceId;
	// The caller's own paired machine, the one the file was copied from.
	const device = await getPairedDevice(locals, deviceId);
	const workspaceId = file.provenance.kind === "machine" ? file.provenance.workspaceId : "";
	const audit = (outcome: string, bytes?: number) =>
		recordCodeAudit(event, {
			action: "files.write",
			deviceId,
			workspaceId,
			path: file.path,
			outcome,
			...(bytes !== undefined ? { bytes } : {}),
		});
	// The same three gates as the explorer's editor: the deployment's switch, galopin implementing
	// the write, and the machine's own policy (galopin checks its policy again on its side).
	if (
		!codeFilesEnabled() ||
		!codeFileWriteEnabled() ||
		device.policy?.files === "off" ||
		fileSaveBlock(true, device) !== null
	) {
		await recordCodeAudit(event, { action: "files.write.refused", deviceId, workspaceId });
		return json({ saved: false, reason: "disabled" satisfies EditRefusal }, { status: 403 });
	}
	const outcome = await saveAgentEdit(new MachineLink(deviceId), {
		userId: locals.user._id,
		fileId,
		baseSha256: body.baseSha256,
		content: body.content,
		session: body.session,
	});
	if (outcome.saved) {
		await audit("ok", outcome.version.size);
		return json({ saved: true, artifact: toAgentArtifactDto(outcome.file) });
	}
	if (outcome.reason === "unchanged") return json({ saved: false, reason: "unchanged" });
	await audit(outcome.reason);
	return json(
		{
			saved: false,
			reason: outcome.reason,
			...("revision" in outcome && outcome.revision !== undefined
				? { revision: outcome.revision }
				: {}),
		},
		{ status: STATUS[outcome.reason] }
	);
};
