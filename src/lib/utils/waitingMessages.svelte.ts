/**
 * The chat page's side of messages sent while a reply runs (ADR 0172,
 * docs/dev/public-api-send.md). The server keeps and sends them; this lists the open chat's,
 * stores new ones, takes them back into the box, and has the page load a turn they started.
 */
import { v4 } from "uuid";
import type { z } from "zod";
import type {
	listWaitingMessagesEndpoint,
	waitingMessageSchema,
	withdrawWaitingMessageEndpoint,
	addWaitingMessageEndpoint,
} from "#lib/api/v3/waitingMessages.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
import {
	sendRefusalSentence,
	sendRefused,
	sendRetry,
	uploadAttachments,
} from "#lib/utils/apiSend.ts";
import { removeUploads, uploadsSent } from "#lib/utils/apiUpload.ts";
import { base } from "#lib/utils/base.ts";
import { m } from "#lib/paraglide/messages.js";

type Stored = z.output<typeof waitingMessageSchema>;
export type WaitingContent = z.output<typeof withdrawWaitingMessageEndpoint.response>;
type AddBody = z.input<typeof addWaitingMessageEndpoint.body>;

/** One line above the box. */
export interface WaitingItem {
	id: string;
	text: string;
	files: number;
	/** Still on its way, or being sent: it cannot be taken back now. */
	busy: boolean;
}

/** What goes back into the box: the messages' text as one, their files, and what was lost. */
export interface Returned {
	text: string;
	files: File[];
	dictated: boolean;
	lostFiles: boolean;
	/** Text given back just before, which `text` now holds too. */
	replaces?: string;
}

export interface WaitingHost {
	/** Whether the chat is on screen and staying. */
	showing: (chat: string) => boolean;
	/** The messages of the chat on screen. */
	messages: () => { id: string; from: string; content: string; ancestors?: string[] }[];
	giveBack: (chat: string, returned: Returned) => void;
	/** Keeps a text the server does not have yet in the chat's draft, and takes it out again. */
	keep: (chat: string, text: string) => void;
	unkeep: (chat: string, text: string) => void;
	/** Loads the chat again, to show a turn that was started; false when now is no time for it. */
	reload: (chat: string) => Promise<boolean>;
	failed: (sentence: string) => void;
}

/** How often the list is read while something waits. */
export const waitingPoll = { ms: 1500 };
/** How long a tab that did not press Stop leaves held messages to the one that did. */
export const waitingHold = { ms: 1500 };

const path = (chat: string) => `/conversations/${encodeURIComponent(chat)}/waiting-messages`;

async function uploadedFile(upload: WaitingContent["uploads"][number]): Promise<File> {
	const response = await fetch(`${base}/api/v3/uploads/${encodeURIComponent(upload.id)}/content`);
	if (!response.ok) throw new Error(response.statusText);
	return new File([await response.blob()], upload.name, { type: upload.type });
}

/** A message on its way to the server. */
interface Adding extends WaitingItem {
	chat: string;
	/** Stands for a "Stop and send", which is not queued behind anything. */
	placeholder?: boolean;
	/** Its text is in the chat's draft. */
	kept?: boolean;
}

/** A withdrawal that has not been answered. */
interface Pending {
	/** Its id, to repeat it with. */
	take: string;
	/** What it was for: to drop the message, or to give it back (an edit, or a held one). */
	intent: "cancel" | "back";
	/** The user was told that it got no answer. */
	told: boolean;
}

/** The server said no to a withdrawal. A 500 does not say what it did: it may be repeated. */
const withdrawalRefused = (err: unknown): boolean =>
	sendRefused(err) && !(err instanceof ApiV3Error && err.code === "internal");

/** Why a message was not sent, in the user's language where there is a sentence for it. */
function refusalSentence({ code, detail }: NonNullable<Stored["refusal"]>): string {
	if (code === "model_gone") return m["chats.model_gone"]();
	if (code === "rate_limited") return m["app.errors.rate_limited"]();
	if (code === "unauthenticated") return m["app.signed_out"]();
	return detail ?? m["app.errors.default"]();
}

export class WaitingMessages {
	#host: WaitingHost;
	/** What the server holds, by chat. */
	#stored = $state<Record<string, Stored[]>>({});
	/** Messages on their way to the server. */
	#adding = $state<Adding[]>([]);
	/** The files of the messages this page stored, to give back without fetching them. */
	#files = new Map<string, File[]>();
	/** The withdrawals not answered yet, by message. */
	#takes = new Map<string, Pending>();
	/** Messages being withdrawn now: asked twice, the same `take` would answer twice. */
	#taking = new Set<string>();
	/** Bumped by every change made here, so that an older reading is not applied over it. */
	#version = 0;
	#reading: Promise<void> | undefined;
	#again = false;
	/** The chat asked for last: what one more reading is of. */
	#wanted = "";
	/** A chat's messages go to the server in the order they were written. */
	#queues = new Map<string, Promise<unknown>>();
	/** Chats where this tab pressed Stop: their held messages come back here first. */
	#stopped = new Set<string>();
	/** Chats that were deleted: nothing more is read. */
	#gone = new Set<string>();
	/** The oldest held message of a chat, and since when this tab has seen it held. */
	#heldSince = new Map<string, { id: string; at: number }>();

	constructor(host: WaitingHost) {
		this.#host = host;
	}

	/** The server's rows of `chat` that are not yet in the thread. */
	#unsent(chat: string): Stored[] {
		let rows = (this.#stored[chat] ?? []).filter((row) => row.state !== "held");
		for (const message of this.#host.messages()) {
			if (!rows.length) break;
			const byId = rows.filter((row) => row.sentMessageId !== message.id);
			if (byId.length < rows.length) rows = byId;
			else if (message.from === "user" && message.ancestors?.at(-1) === rows[0].waitsFor) {
				// The oldest ones go as one message, their texts joined: only the whole of it hides them.
				const texts: string[] = [];
				const end = rows.findIndex((row) => {
					if (!row.text) return false;
					texts.push(row.text);
					return texts.join("\n\n") === message.content;
				});
				if (end >= 0) rows = rows.slice(end + 1);
			}
		}
		return rows;
	}

	/** The lines to show above the box of `chat`. */
	items(chat: string): WaitingItem[] {
		const stored = this.#unsent(chat).map((row) => ({
			id: row.id,
			text: row.text ?? "",
			files: row.uploads.length + row.files.length,
			busy: row.state === "sending",
		}));
		const adding = this.#adding
			.filter((item) => item.chat === chat && !stored.some((row) => row.id === item.id))
			.map(({ id, text, files, busy }) => ({ id, text, files, busy }));
		return [...stored, ...adding];
	}

	/** Whether a message is still on its way into the chat, so that the next one goes behind it. */
	expects(chat: string): boolean {
		if (this.#stopped.has(chat)) return false;
		return (
			this.#unsent(chat).length > 0 ||
			this.#adding.some((item) => item.chat === chat && !item.placeholder)
		);
	}

	/** Whether the server holds something for `chat`, so that it is worth reading again. */
	has(chat: string): boolean {
		return (this.#stored[chat]?.length ?? 0) > 0;
	}

	/** This tab presses Stop: what it holds back comes to this box. */
	stopping(chat: string): void {
		this.#stopped.add(chat);
	}

	/** The user is leaving or reloading: what the server does not have yet goes in the draft. */
	keepUnsent(chat: string): void {
		// Newest first: each is put ahead of the one before.
		for (const item of [...this.#adding].reverse()) {
			if (item.chat !== chat || item.kept || !item.text) continue;
			item.kept = true;
			this.#host.keep(chat, item.text);
		}
	}

	#unkeep(id: string): void {
		const item = this.#adding.find((entry) => entry.id === id);
		if (!item?.kept) return;
		item.kept = false;
		this.#host.unkeep(item.chat, item.text);
	}

	#remove(id: string): void {
		this.#adding = this.#adding.filter((item) => item.id !== id);
	}

	/** Shows a message as on its way; the answer takes it away. */
	placeholder(chat: string, text: string, files: number): () => void {
		const id = v4();
		this.#adding = [...this.#adding, { id, chat, text, files, busy: true, placeholder: true }];
		return () => {
			this.#unkeep(id);
			this.#remove(id);
		};
	}

	/** The chat was deleted, and its messages with it: their text goes back in the box. */
	abandon(chat: string): void {
		this.#gone.add(chat);
		const rows = this.#unsent(chat).filter((row) => this.#takes.get(row.id)?.intent !== "cancel");
		const files = rows.flatMap((row) => this.#files.get(row.id) ?? []);
		const lost = rows.filter((row) => row.uploads.length > 0 && !this.#files.has(row.id));
		for (const row of this.#stored[chat] ?? []) {
			this.#files.delete(row.id);
			this.#takes.delete(row.id);
		}
		this.#stored = { ...this.#stored, [chat]: [] };
		if (!rows.length) return;
		this.#host.giveBack(chat, {
			text: rows.flatMap((row) => row.text ?? []).join("\n\n"),
			files,
			dictated: rows.some((row) => row.dictated),
			lostFiles: lost.length > 0 || rows.some((row) => row.files.length > 0),
		});
	}

	#setRows(chat: string, rows: Stored[]): void {
		this.#stored = { ...this.#stored, [chat]: rows };
	}

	/**
	 * Stores a message to be sent when `waitsFor` ends. `ready` answers whether the server has
	 * that reply yet. A message that is not taken goes back in the box.
	 */
	add(
		chat: string,
		message: { text: string; files: File[]; dictated: boolean; waitsFor: string } & Pick<
			AddBody,
			"timezone" | "location" | "abilities"
		>,
		ready: Promise<boolean>
	): Promise<void> {
		const { text, files, dictated, waitsFor, ...context } = message;
		const messageId = v4();
		this.#stopped.delete(chat);
		this.#adding = [
			...this.#adding,
			{ id: messageId, chat, text, files: files.length, busy: true },
		];
		const giveBack = () => {
			// Left, with the text already in that chat's draft: it stays as it is.
			const kept = this.#adding.find((item) => item.id === messageId)?.kept;
			const stays = kept && !this.#host.showing(chat);
			if (!stays) this.#unkeep(messageId);
			this.#host.giveBack(chat, { text: stays ? "" : text, files, dictated, lostFiles: false });
		};
		const store = async () => {
			let uploads: string[] = [];
			try {
				if (!(await ready)) return giveBack();
				if (files.length) {
					uploads = await uploadAttachments(files, new AbortController().signal);
				}
				// Once posted, the server may be using them: only its refusal gives them back.
				uploadsSent(uploads);
				const row = await this.#post(chat, {
					messageId,
					waitsFor,
					...(text ? { text } : {}),
					...(uploads.length ? { uploads } : {}),
					...(dictated ? { dictated: true } : {}),
					...context,
				});
				this.#unkeep(messageId);
				this.#files.set(messageId, files);
				this.#version++;
				this.#setRows(chat, [...(this.#stored[chat] ?? []).filter((r) => r.id !== row.id), row]);
			} catch (err) {
				if (sendRefused(err)) removeUploads(uploads);
				this.#host.failed(sendRefusalSentence(err));
				giveBack();
			} finally {
				this.#remove(messageId);
			}
		};
		const queue = this.#queues.get(chat) ?? Promise.resolve();
		const done = queue.then(store).then(() => this.refresh(chat));
		this.#queues.set(
			chat,
			done.catch(() => {})
		);
		return done;
	}

	/** Safe to repeat, so a lost answer is asked for again. */
	async #post(chat: string, body: AddBody): Promise<Stored> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await apiV3<Stored>(path(chat), { method: "POST", body });
			} catch (err) {
				const delay = sendRetry.delaysMs[attempt];
				if (sendRefused(err) || delay === undefined) throw err;
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
		}
	}

	/**
	 * Takes one back from the server; nothing when another tab has it, or it is already sent.
	 * One that got no answer stays pending, and `#read` asks again.
	 */
	async #withdraw(
		chat: string,
		id: string,
		intent: Pending["intent"],
		{ again = true, automatic = false } = {}
	): Promise<WaitingContent | undefined> {
		if (this.#taking.has(id)) return undefined;
		this.#taking.add(id);
		const before = this.#takes.get(id);
		const pending = { take: before?.take ?? v4(), intent, told: before?.told ?? false };
		this.#takes.set(id, pending);
		try {
			const content = await this.#delete(chat, id, pending.take, again);
			this.#takes.delete(id);
			this.#version++;
			this.#setRows(
				chat,
				(this.#stored[chat] ?? []).filter((row) => row.id !== id)
			);
			return content;
		} catch (err) {
			if (withdrawalRefused(err)) {
				this.#takes.delete(id);
				this.#files.delete(id);
				if (err instanceof ApiV3Error && err.status === 404) return undefined;
			}
			// Asked again by the page itself: one telling is enough.
			if (automatic && pending.told) return undefined;
			pending.told = true;
			this.#host.failed(sendRefusalSentence(err));
			return undefined;
		} finally {
			this.#taking.delete(id);
		}
	}

	/** Safe to repeat with its `take`, so a lost answer is asked for again. */
	async #delete(chat: string, id: string, take: string, again: boolean): Promise<WaitingContent> {
		const url = `${path(chat)}/${encodeURIComponent(id)}?take=${take}`;
		for (let attempt = 0; ; attempt++) {
			try {
				return await apiV3<WaitingContent>(url, { method: "DELETE" });
			} catch (err) {
				const delay = again ? sendRetry.delaysMs[attempt] : undefined;
				if (withdrawalRefused(err) || delay === undefined) throw err;
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
		}
	}

	async cancel(chat: string, id: string): Promise<void> {
		const content = await this.#withdraw(chat, id, "cancel");
		if (content) this.#drop(content);
		await this.refresh(chat);
	}

	/** What a cancelled message held goes. */
	#drop(content: WaitingContent): void {
		removeUploads(content.uploads.map((upload) => upload.id));
		this.#files.delete(content.id);
	}

	async edit(chat: string, id: string): Promise<void> {
		const content = await this.#withdraw(chat, id, "back");
		if (content) {
			this.#giveText(chat, [content]);
			await this.#return(chat, [content]);
		}
		await this.refresh(chat);
	}

	/**
	 * Puts the text of what was taken back in the box at once, before anything else can fail.
	 * `before` is what an earlier call gave for the first of them.
	 */
	#giveText(chat: string, contents: WaitingContent[], before = ""): string {
		const text = contents.flatMap((content) => content.text ?? []).join("\n\n");
		if (text === before) return text;
		const dictated = contents.some((content) => content.dictated);
		const replaces = before || undefined;
		this.#host.giveBack(chat, { text, files: [], dictated, lostFiles: false, replaces });
		return text;
	}

	/** Puts the files of what was taken back into the box; the text is there already. */
	async #return(chat: string, contents: WaitingContent[]): Promise<void> {
		const files: File[] = [];
		let lostFiles = false;
		for (const content of contents) {
			const kept = this.#files.get(content.id);
			this.#files.delete(content.id);
			if (kept) files.push(...kept);
			else {
				for (const upload of content.uploads) {
					try {
						files.push(await uploadedFile(upload));
					} catch {
						lostFiles = true;
					}
				}
			}
			// Files the chat had already, which the box cannot hold.
			if (content.files.length) lostFiles = true;
			removeUploads(content.uploads.map((upload) => upload.id));
		}
		if (files.length || lostFiles) {
			this.#host.giveBack(chat, { text: "", files, dictated: false, lostFiles });
		}
	}

	/** Reads the chat's list again; calls while one reading runs make one more after it. */
	refresh(chat: string): Promise<void> {
		if (this.#gone.has(chat) || !this.#host.showing(chat)) return Promise.resolve();
		this.#wanted = chat;
		if (this.#reading) {
			this.#again = true;
			return this.#reading.then(() => this.#reading);
		}
		this.#reading = this.#read(chat).finally(() => {
			this.#reading = undefined;
			if (this.#again) {
				this.#again = false;
				void this.refresh(this.#wanted);
			}
		});
		return this.#reading;
	}

	async #read(chat: string): Promise<void> {
		const version = this.#version;
		let items: Stored[];
		try {
			const answer = await apiV3<z.output<typeof listWaitingMessagesEndpoint.response>>(path(chat));
			items = answer?.items ?? [];
		} catch {
			return; // the next reading tries again
		}
		if (version !== this.#version || !this.#host.showing(chat)) return;
		const missing = () =>
			(this.#stored[chat] ?? []).filter((row) => !items.some((item) => item.id === row.id));
		if (await this.#recover(chat, missing())) {
			// This reading is older than what was just taken back.
			this.#again = true;
			return;
		}
		if (version !== this.#version || !this.#host.showing(chat)) return;
		// One whose withdrawal is not answered may be gone for that: it was not sent.
		const pending = (row: Stored) => this.#takes.has(row.id) || this.#taking.has(row.id);
		// One that is gone was sent: its turn is loaded before its line goes, so neither flickers
		// nor shows twice.
		const gone = missing().filter((row) => !pending(row));
		if (gone.length && !(await this.#host.reload(chat))) return;
		for (const row of gone) if (!this.#takes.has(row.id)) this.#files.delete(row.id);
		// The load may have found the chat deleted.
		if (version !== this.#version || this.#gone.has(chat)) return;
		const kept = missing().filter(pending);
		this.#setRows(
			chat,
			[...items, ...kept].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		);
		await this.#takeHeld(chat, items);
	}

	/**
	 * Asks once more for what is gone from the list while its withdrawal is unanswered: the server
	 * may have taken it for us. Answers whether anything came.
	 */
	async #recover(chat: string, rows: Stored[]): Promise<boolean> {
		let came = false;
		for (const row of rows) {
			const intent = this.#takes.get(row.id)?.intent;
			if (!intent || !this.#host.showing(chat)) continue;
			const content = await this.#withdraw(chat, row.id, intent, {
				again: false,
				automatic: true,
			});
			if (!content) continue;
			came = true;
			if (intent === "cancel") {
				this.#drop(content);
				continue;
			}
			this.#giveText(chat, [content]);
			if (row.refusal) this.#host.failed(refusalSentence(row.refusal));
			await this.#return(chat, [content]);
		}
		return came;
	}

	/**
	 * Held messages are not sent by themselves: they go back in the box, all in one tab. That is
	 * the one that pressed Stop, else whichever visible one first takes the oldest.
	 */
	async #takeHeld(chat: string, items: Stored[]): Promise<void> {
		// One the user cancelled stays in its line, whether or not the server heard it.
		const held = items.filter(
			(item) => item.state === "held" && this.#takes.get(item.id)?.intent !== "cancel"
		);
		if (!held.length) {
			this.#heldSince.delete(chat);
			if (!items.length) this.#stopped.delete(chat);
			return;
		}
		if (document.visibilityState === "hidden") return;
		if (!this.#stopped.has(chat)) {
			const seen = this.#heldSince.get(chat);
			if (seen?.id !== held[0].id) {
				this.#heldSince.set(chat, { id: held[0].id, at: Date.now() });
				return;
			}
			if (Date.now() - seen.at < waitingHold.ms) return;
		}
		const taken: WaitingContent[] = [];
		let given = "";
		for (const row of held) {
			const content = await this.#withdraw(chat, row.id, "back", { automatic: true });
			// Another tab has the oldest: it takes the others too.
			if (!content && !taken.length) return;
			if (content) {
				taken.push(content);
				given = this.#giveText(chat, taken, given);
			}
		}
		this.#heldSince.delete(chat);
		this.#stopped.delete(chat);
		const refusal = held.find((row) => row.refusal)?.refusal;
		if (refusal) this.#host.failed(refusalSentence(refusal));
		await this.#return(chat, taken);
	}
}
