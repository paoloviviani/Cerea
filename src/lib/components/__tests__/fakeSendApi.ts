/**
 * The send, uploads and reply stream of `/api/v3` as the chat page's tests drive them. A send is
 * answered 202 and its reply streamed by the script the test gives, or with the test's refusal.
 */
import { FakeReplyStream } from "./fakeReplyStream.ts";
import type { SendRequest } from "#lib/utils/apiSend.ts";

export type ReplyScript = (stream: FakeReplyStream) => void;

export const problem = (status: number, code: string, detail = code) =>
	Response.json({ status, code, detail }, { status });

const update = (type: string, fields: object) => ({ type, afterPart: 1, [type]: fields });

/** A reply that says `text` and is done. */
export const finished =
	(text: string): ReplyScript =>
	(stream) => {
		stream.replay("");
		stream.delta(text, 1);
		stream.emit("finalAnswer", update("finalAnswer", { interrupted: false }), 2);
		stream.emit("status", update("status", { status: "finished" }), 3);
		stream.emit("turnState", update("turnState", { state: "done", serverNow: Date.now() }), 4);
		stream.emit("end", { status: "done" });
	};

/** A reply that says something and stays open. */
export const running =
	(text = "partial"): ReplyScript =>
	(stream) => {
		stream.replay("");
		stream.delta(text, 1);
	};

/** A reply that dies after a few words. */
export const failing =
	(text: string, message: string): ReplyScript =>
	(stream) => {
		stream.replay("");
		stream.delta(text, 1);
		stream.emit("status", update("status", { status: "error", message }), 2);
		stream.emit("turnState", update("turnState", { state: "failed", serverNow: Date.now() }), 3);
		stream.emit("end", { status: "failed" });
	};

const scripts = new Map<string, ReplyScript>();
let uploads = 0;

/** To stub `EventSource` with, once per test. */
export function fakeReplies(): typeof FakeReplyStream {
	scripts.clear();
	FakeReplyStream.reset();
	FakeReplyStream.onOpen = (stream) => {
		const id = decodeURIComponent(stream.url.match(/messages\/([^/]+)\/events/)?.[1] ?? "");
		scripts.get(id)?.(stream);
	};
	return FakeReplyStream;
}

/** The answer to a send: the script's reply behind a 202, or the refusal as it is. */
export async function answerSend(
	body: SendRequest,
	answer: Response | ReplyScript | Promise<Response | ReplyScript>
): Promise<Response> {
	const given = await answer;
	if (given instanceof Response) return given;
	scripts.set(body.replyId, given);
	return Response.json(
		{ messageId: body.messageId ?? "", replyId: body.replyId, eventNumber: 0 },
		{ status: 202 }
	);
}

/** An upload's requests, or undefined for any other request. */
export function answerUpload(url: string, init?: RequestInit): Response | undefined {
	if (url.endsWith("/api/v3/uploads") && init?.method === "POST") {
		return new Response(null, {
			status: 201,
			headers: { location: `/api/v3/uploads/up${++uploads}` },
		});
	}
	if (url.includes("/api/v3/uploads/")) return new Response(null, { status: 204 });
}
