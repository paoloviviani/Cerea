/**
 * "Open browser" as a request (`/api/v2/browser/open` and `/api/v3/browser/open`): what is checked,
 * in order, before a page is opened. The conversation is the user's, the computer is theirs and its
 * browser is ready, the address is http(s).
 */
import { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { browseMachinesFor } from "./availability";
import { mongoChoiceStore } from "./machineChoice";
import { openBrowserPage, parseOpenUrl, type OpenResult } from "./open";

export type OpenRefusal =
	"no_conversation" | "no_computer" | "offline" | Extract<OpenResult, { ok: false }>["code"];

export type OpenOutcome =
	| Extract<OpenResult, { ok: true }>
	| { ok: false; code: OpenRefusal; status: number; message: string };

export async function ownsConversation(locals: App.Locals, id: string): Promise<boolean> {
	if (!ObjectId.isValid(id)) return false;
	return Boolean(
		await collections.conversations.findOne(
			{ _id: new ObjectId(id), ...ownerCondition(locals) },
			{ projection: { _id: 1 } }
		)
	);
}

export async function openFor(
	locals: App.Locals,
	userId: ObjectId,
	request: { deviceId: string; url?: string; conversationId?: string }
): Promise<OpenOutcome> {
	const { deviceId, conversationId } = request;
	const refuse = (code: OpenRefusal, status: number, message: string) =>
		({ ok: false, code, status, message }) as const;
	if (conversationId !== undefined && !(await ownsConversation(locals, conversationId))) {
		return refuse("no_conversation", 404, "Conversation not found");
	}
	// The computer must be the caller's own, paired.
	const name = await mongoChoiceStore.nameOf(userId, deviceId);
	if (name === undefined) return refuse("no_computer", 404, "No such computer.");
	const machine = (await browseMachinesFor(locals)).find((m) => m.id === deviceId);
	if (!machine) return refuse("offline", 409, `${name} is offline.`);
	const address = parseOpenUrl(request.url);
	if ("error" in address) return refuse("bad_url", 400, address.error);
	return openBrowserPage({ userId, machine, url: address.url, conversationId });
}
