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
import { getPairedDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { ownedAgentCopy, writeAgentEdit } from "#lib/server/code/panel/artifacts.ts";
import { toAgentArtifactDto, type EditRefusal } from "#lib/server/transfer/agentArtifacts.ts";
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

	const file = await ownedAgentCopy(locals.user._id, new ObjectId(params.id));
	if (!file) error(404, "No such artifact.");
	// The caller's own paired machine, the one the file was copied from.
	const device = await getPairedDevice(locals, file.scope.deviceId);
	const outcome = await writeAgentEdit(event, locals.user._id, device, file, body);
	if (outcome.saved) return json({ saved: true, artifact: toAgentArtifactDto(outcome.file) });
	if ("gate" in outcome) {
		return json({ saved: false, reason: "disabled" satisfies EditRefusal }, { status: 403 });
	}
	if (outcome.reason === "unchanged") return json({ saved: false, reason: "unchanged" });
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
