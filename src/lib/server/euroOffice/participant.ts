import { randomBytes } from "node:crypto";
import type { ObjectId } from "mongodb";
import { logger } from "$lib/server/logger";
import { euroOfficeConfig } from "./config";
import { buildEditorSession } from "./session";
import { getLive, removeSession } from "$lib/server/documents/live/liveDocument";
import { isSessionOpen } from "./commandService";

/**
 * The assistant as a participant in an open document (ADR 0135 §2): a client of the co-editor
 * service (`coeditor/`), which runs a headless browser that joins the user's editing session as
 * "Cerea assistant". Cerea builds the signed editor configuration (it holds the secret) and the
 * service only opens it; the service takes typed operations and answers the live text.
 *
 * Off unless `CHAT_COEDITOR_URL` and `CHAT_COEDITOR_TOKEN` are both set (the kit's `coeditor`
 * profile sets them). A participant exists only while the user has an editor open on the file:
 * with none, callers use the stored file as before.
 */
export const ASSISTANT_NAME = "Cerea assistant";
export const ASSISTANT_USER_PREFIX = "cerea-assistant:";
const REQUEST_TIMEOUT_MS = 90_000;

export interface CoeditorSettings {
	url: string;
	token: string;
}

export function coeditorSettings(): CoeditorSettings | null {
	const url = String(process.env.CHAT_COEDITOR_URL ?? "")
		.trim()
		.replace(/\/+$/, "");
	const token = String(process.env.CHAT_COEDITOR_TOKEN ?? "").trim();
	if (!url || token.length < 32) return null;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	} catch {
		return null;
	}
	return { url, token };
}

/** The assistant's user id in the editor: one per conversation, so two users never share one. */
export const assistantUserId = (conversationId: ObjectId | string) =>
	`${ASSISTANT_USER_PREFIX}${String(conversationId)}`;

/** Whether an editor user id (from a save report's `users`) is the assistant's. */
export const isAssistantUser = (id: unknown) =>
	typeof id === "string" && id.startsWith(ASSISTANT_USER_PREFIX);

async function api(
	settings: CoeditorSettings,
	path: string,
	init: { method?: string; body?: unknown } = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
	const res = await fetch(`${settings.url}${path}`, {
		method: init.method ?? "GET",
		headers: {
			authorization: `Bearer ${settings.token}`,
			...(init.body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
		redirect: "error",
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	return { status: res.status, body };
}

/** The participants Cerea started, by the editor session key they joined (this process only). */
const joined = new Map<string, { room: string; conversationId: string; name: string }>();
const starting = new Map<string, Promise<ParticipantResult>>();

export type ParticipantResult =
	| { ok: true; key: string; room: string; editor: "word" | "cell" | "slide" }
	| { ok: false; reason: "off" | "no_editor_open" | "busy" | "failed" };

/**
 * Make sure the assistant is in the document the user has open, and say how to reach it. Starting
 * takes a few seconds (the editor loads); calls for the same document share one start.
 */
export function ensureParticipant(
	conversationId: ObjectId,
	name: string
): Promise<ParticipantResult> {
	const id = `${conversationId.toString()}:${name}`;
	const running = starting.get(id);
	if (running) return running;
	const run = start(conversationId, name).finally(() => starting.delete(id));
	starting.set(id, run);
	return run;
}

async function start(conversationId: ObjectId, name: string): Promise<ParticipantResult> {
	const settings = coeditorSettings();
	if (!settings || !euroOfficeConfig()) return { ok: false, reason: "off" };
	const live = await getLive(conversationId, name);
	// The newest open session that can be joined (one recorded with what a join needs). A recorded
	// session the server no longer holds is forgotten: joining its key would open the file afresh.
	let session: NonNullable<typeof live>["sessions"][number] | undefined;
	for (const candidate of [...(live?.sessions ?? [])].reverse()) {
		if (!candidate.sha || !candidate.messageId || !candidate.key) continue;
		if ((await isSessionOpen(candidate.key)) === false) {
			await removeSession(conversationId, name, candidate.key);
			continue;
		}
		session = candidate;
		break;
	}
	if (!live || !session?.sha || !session.messageId) return { ok: false, reason: "no_editor_open" };
	const have = joined.get(session.key);
	if (have) {
		const still = await api(settings, `/v1/participants/${encodeURIComponent(have.room)}`).catch(
			() => null
		);
		if (still?.status === 200) {
			return { ok: true, key: session.key, room: have.room, editor: still.body.editor as never };
		}
		joined.delete(session.key);
	}
	try {
		const info = await api(settings, "/v1/info");
		if (info.status !== 200 || typeof info.body.pluginBase !== "string") throw new Error("info");
		const room = randomBytes(18).toString("base64url");
		const built = await buildEditorSession({
			scope: {
				cid: conversationId.toString(),
				name,
				sha: session.sha,
				mid: session.messageId,
				...(session.userId ? { uid: session.userId.toString() } : {}),
			},
			mode: "edit",
			mobile: false,
			layout: "compact",
			lang: "en",
			user: { id: assistantUserId(conversationId), name: ASSISTANT_NAME },
			participant: {
				pluginConfigUrl: `${info.body.pluginBase}/${room}/config.json`,
				pluginGuid: String(info.body.pluginGuid),
			},
		});
		if (!built || built.key !== session.key) return { ok: false, reason: "failed" };
		const made = await api(settings, "/v1/participants", {
			method: "POST",
			body: { room, apiUrl: built.apiUrl, config: built.config },
		});
		if (made.status === 429) return { ok: false, reason: "busy" };
		if (made.status !== 201) {
			logger.warn({ status: made.status }, "euro_office_participant_start_failed");
			return { ok: false, reason: "failed" };
		}
		joined.set(session.key, { room, conversationId: conversationId.toString(), name });
		return { ok: true, key: session.key, room, editor: made.body.editor as never };
	} catch (err) {
		logger.warn({ err: (err as Error)?.message }, "euro_office_participant_start_failed");
		return { ok: false, reason: "failed" };
	}
}

export type EditorOperation = { op: string } & Record<string, unknown>;

/** Apply operations in the open document (the service checks each one); one result per operation run. */
export async function applyOperations(
	room: string,
	ops: EditorOperation[]
): Promise<Array<{ ok: boolean; result?: unknown; error?: string }>> {
	const settings = coeditorSettings();
	if (!settings) throw new Error("the co-editor is not configured");
	const res = await api(settings, `/v1/participants/${encodeURIComponent(room)}/ops`, {
		method: "POST",
		body: { ops },
	});
	if (res.status !== 200)
		throw new Error(String(res.body.error ?? `co-editor answered ${res.status}`));
	return res.body.results as never;
}

/**
 * The live content of the open document, as the assistant's own session reads it. A workbook is read
 * one sheet at a time (`sheet`, else the active one).
 */
export async function readLiveContent(
	room: string,
	options?: { sheet?: string }
): Promise<unknown> {
	const settings = coeditorSettings();
	if (!settings) throw new Error("the co-editor is not configured");
	const query = options?.sheet ? `?sheet=${encodeURIComponent(options.sheet)}` : "";
	const res = await api(settings, `/v1/participants/${encodeURIComponent(room)}/text${query}`);
	if (res.status !== 200)
		throw new Error(String(res.body.error ?? `co-editor answered ${res.status}`));
	return res.body.content;
}

/** Let the assistant go: the user's last editor closed, or the turn is over. Never throws. */
export async function stopParticipant(key: string): Promise<boolean> {
	const have = joined.get(key);
	if (!have) return false;
	joined.delete(key);
	const settings = coeditorSettings();
	if (!settings) return false;
	try {
		await api(settings, `/v1/participants/${encodeURIComponent(have.room)}`, { method: "DELETE" });
		return true;
	} catch (err) {
		logger.warn({ err: (err as Error)?.message }, "euro_office_participant_stop_failed");
		return false;
	}
}

/**
 * A save report for a key names who is still in the document. When only the assistant is left, the
 * user's last editor has closed: the assistant leaves now, or the server would wait for it (and
 * send no closing save) until it leaves on its own.
 */
export async function onEditorUsers(key: string, users: unknown): Promise<void> {
	if (!joined.has(key) || !Array.isArray(users)) return;
	if (users.length > 0 && users.every(isAssistantUser)) await stopParticipant(key);
}

export function resetParticipantsForTests(): void {
	joined.clear();
	starting.clear();
}
