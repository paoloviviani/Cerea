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
}

export interface WaitingHost {
	/** Whether the chat is on screen and staying. */
	showing: (chat: string) => boolean;
	/** The messages of the chat on screen. */
	messages: () => { id: string; from: string; content: string; ancestors?: string[] }[];
	giveBack: (chat: string, returned: Returned) => void;
	/** Loads the chat again, to show a turn that was started; false when now is no time for it. */
	reload: (chat: string) => Promise<boolean>;
	failed: (sentence: string) => void;
}

/** How often the list is read while something waits. */
export const waitingPoll = { ms: 1500 };

const path = (chat: string) => `/conversations/${encodeURIComponent(chat)}/waiting-messages`;

async function uploadedFile(upload: WaitingContent["uploads"][number]): Promise<File> {
	const response = await fetch(`${base}/api/v3/uploads/${encodeURIComponent(upload.id)}/content`);
	if (!response.ok) throw new Error(response.statusText);
	return new File([await response.blob()], upload.name, { type: upload.type });
}

export class WaitingMessages {
	#host: WaitingHost;
	/** What the server holds, and the chat it was read for. */
	#chat = $state("");
	#stored = $state<Stored[]>([]);
	/** Messages on their way to the server. */
	#adding = $state<(WaitingItem & { chat: string })[]>([]);
	/** The files of the messages this page stored, to give back without fetching them. */
	#files = new Map<string, File[]>();
	/** Bumped by every change made here, so that an older reading is not applied over it. */
	#version = 0;
	#reading: Promise<void> | undefined;
	#again = false;
	/** Messages go to the server in the order they were written. */
	#queue: Promise<unknown> = Promise.resolve();

	constructor(host: WaitingHost) {
		this.#host = host;
	}

	/** The lines to show above the box of `chat`. */
	items(chat: string): WaitingItem[] {
		const messages = this.#host.messages();
		const sent = (row: Stored) =>
			messages.some(
				(message) =>
					message.id === row.sentMessageId ||
					(message.from === "user" &&
						message.ancestors?.at(-1) === row.waitsFor &&
						message.content.includes(row.text ?? ""))
			);
		const stored = (this.#chat === chat ? this.#stored : [])
			.filter((row) => row.state !== "held" && !sent(row))
			.map((row) => ({
				id: row.id,
				text: row.text ?? "",
				files: row.uploads.length + row.files.length,
				busy: row.state === "sending",
			}));
		const adding = this.#adding.filter(
			(item) => item.chat === chat && !stored.some((row) => row.id === item.id)
		);
		return [...stored, ...adding];
	}

	/** Whether the server holds something for `chat`, so that it is worth reading again. */
	has(chat: string): boolean {
		return this.#chat === chat && this.#stored.length > 0;
	}

	/** Shows a message as on its way; the answer takes it away. */
	placeholder(chat: string, text: string, files: number): () => void {
		const id = v4();
		this.#adding = [...this.#adding, { id, chat, text, files, busy: true }];
		return () => (this.#adding = this.#adding.filter((item) => item.id !== id));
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
		this.#adding = [
			...this.#adding,
			{ id: messageId, chat, text, files: files.length, busy: true },
		];
		const giveBack = () => this.#host.giveBack(chat, { text, files, dictated, lostFiles: false });
		const store = async () => {
			let uploads: string[] = [];
			try {
				if (!(await ready)) return giveBack();
				if (files.length) {
					uploads = await uploadAttachments(files, new AbortController().signal);
				}
				const row = await this.#post(chat, {
					messageId,
					waitsFor,
					...(text ? { text } : {}),
					...(uploads.length ? { uploads } : {}),
					...(dictated ? { dictated: true } : {}),
					...context,
				});
				uploadsSent(uploads);
				this.#files.set(messageId, files);
				this.#version++;
				if (this.#chat !== chat) this.#stored = [];
				this.#chat = chat;
				this.#stored = [...this.#stored.filter((r) => r.id !== row.id), row];
			} catch (err) {
				if (sendRefused(err)) removeUploads(uploads);
				this.#host.failed(sendRefusalSentence(err));
				giveBack();
			} finally {
				this.#adding = this.#adding.filter((item) => item.id !== messageId);
			}
		};
		const done = this.#queue.then(store).then(() => this.refresh(chat));
		this.#queue = done.catch(() => {});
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

	/** Takes one back from the server; nothing when another tab has it, or it is already sent. */
	async #withdraw(chat: string, id: string): Promise<WaitingContent | undefined> {
		try {
			const content = await apiV3<WaitingContent>(`${path(chat)}/${encodeURIComponent(id)}`, {
				method: "DELETE",
			});
			this.#version++;
			this.#stored = this.#stored.filter((row) => row.id !== id);
			return content;
		} catch (err) {
			if (!(err instanceof ApiV3Error && err.status === 404)) {
				this.#host.failed(sendRefusalSentence(err));
			}
			return undefined;
		}
	}

	async cancel(chat: string, id: string): Promise<void> {
		const content = await this.#withdraw(chat, id);
		if (content) removeUploads(content.uploads.map((upload) => upload.id));
		this.#files.delete(id);
		await this.refresh(chat);
	}

	async edit(chat: string, id: string): Promise<void> {
		const content = await this.#withdraw(chat, id);
		if (content) await this.#return(chat, [content]);
		await this.refresh(chat);
	}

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
		this.#host.giveBack(chat, {
			text: contents.flatMap((content) => content.text ?? []).join("\n\n"),
			files,
			dictated: contents.some((content) => content.dictated),
			lostFiles,
		});
	}

	/** Reads the chat's list again; calls while one reading runs make one more after it. */
	refresh(chat: string): Promise<void> {
		if (this.#reading) {
			this.#again = true;
			return this.#reading.then(() => this.#reading);
		}
		this.#reading = this.#read(chat).finally(() => {
			this.#reading = undefined;
			if (this.#again) {
				this.#again = false;
				void this.refresh(chat);
			}
		});
		return this.#reading;
	}

	async #read(chat: string): Promise<void> {
		if (!this.#host.showing(chat)) return;
		const version = this.#version;
		let items: Stored[];
		try {
			const answer = await apiV3<z.output<typeof listWaitingMessagesEndpoint.response>>(path(chat));
			items = answer?.items ?? [];
		} catch {
			return; // the next reading tries again
		}
		if (version !== this.#version || !this.#host.showing(chat)) return;
		const before = this.#chat === chat ? this.#stored : [];
		// One that is gone was sent: its turn is loaded before its line goes, so neither flickers
		// nor shows twice.
		const gone = before.filter((row) => !items.some((item) => item.id === row.id));
		if (gone.length && !(await this.#host.reload(chat))) return;
		if (version !== this.#version) return;
		this.#chat = chat;
		this.#stored = items;
		// Held ones are not sent by themselves: they go back in the box, in whichever tab wins.
		const held: WaitingContent[] = [];
		for (const row of items.filter((item) => item.state === "held")) {
			const content = await this.#withdraw(chat, row.id);
			if (content) held.push(content);
		}
		if (held.length) await this.#return(chat, held);
	}
}
