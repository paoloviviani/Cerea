/**
 * Agent artifacts (ADR 0150 item 3): the copies Cerea keeps of files an agent showed with
 * `show_user`, on the file engine of ADR 0152.
 *
 * - `GET ?device=&session=`: the session's copies (one artifact per path, its versions), owner-only.
 *   Works with the computer offline: the copies are Cerea's.
 * - `POST`: copy one shown file, made when the user first opens its card or panel (never when the
 *   agent shows it). The request names the session, workspace, path and `show_user` call; the
 *   computer's own transcript confirms the call showed that path in that session, and its kind,
 *   revision and turn are read from there (404 when it cannot be found). Answers `{copied: true, artifact}`, or `{copied: false, reason}` when the file
 *   stays a reference: `unsupported` (not a kind that is copied), `too_large`, `cap` (the session's
 *   copies are at their caps) or `unavailable` (the computer could not be reached or refused;
 *   nothing is recorded, the next open tries again).
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { getAgentDevice, getPairedDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { copyShown } from "#lib/server/code/panel/artifacts.ts";
import { toAgentArtifactDto } from "#lib/server/transfer/agentArtifacts.ts";
import { listScopeFiles, validRelPath } from "#lib/server/transfer/fileRegistry.ts";

const text = (max: number) => z.string().min(1).max(max);

const copyBody = z.object({
	device: text(64),
	workspaceId: text(200),
	sessionId: text(200),
	path: text(1024).refine(validRelPath),
	callId: text(200),
	sources: z.array(z.string().max(1024)).max(200).optional(),
});

export const GET: RequestHandler = async ({ locals, url }) => {
	await requireCodeAgents(locals);
	const device = await getAgentDevice(locals, url.searchParams.get("device"));
	const sessionId = url.searchParams.get("session") ?? "";
	if (!sessionId || sessionId.length > 200) error(400, "Expected ?session=.");
	const files = await listScopeFiles(device.userId, {
		kind: "agentSession",
		deviceId: device._id.toHexString(),
		sessionId,
	});
	return json({ machine: device.name, artifacts: files.map(toAgentArtifactDto) });
};

export const POST: RequestHandler = async (event) => {
	await requireCodeAgents(event.locals);
	const parsed = copyBody.safeParse(await event.request.json().catch(() => null));
	if (!parsed.success) error(400, "Expected the file to copy.");
	const { device: deviceParam, ...shown } = parsed.data;
	const device = await getPairedDevice(event.locals, deviceParam);
	const outcome = await copyShown(event, device, shown);
	return json(
		outcome.copied ? { copied: true, artifact: toAgentArtifactDto(outcome.file) } : outcome
	);
};
