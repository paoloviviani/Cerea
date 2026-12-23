/**
 * The reply stream of `/api/v3` as a test drives it: an `EventSource` whose frames are sent by
 * hand, with `lastEventId` as a browser keeps it (the last `id:` seen, on every event after it).
 */
export class FakeReplyStream {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 2;
	static opened: FakeReplyStream[] = [];
	/** Called for each stream as it opens. */
	static onOpen: ((stream: FakeReplyStream) => void) | undefined;

	readyState = 1;
	lastEventId = "";
	private listeners = new Map<string, Set<(event: MessageEvent) => void>>();

	constructor(readonly url: string) {
		FakeReplyStream.opened.push(this);
		queueMicrotask(() => FakeReplyStream.onOpen?.(this));
	}

	static reset(): void {
		FakeReplyStream.opened = [];
		FakeReplyStream.onOpen = undefined;
	}

	addEventListener(name: string, listener: (event: MessageEvent) => void): void {
		const set = this.listeners.get(name) ?? new Set();
		this.listeners.set(name, set.add(listener));
	}

	close(): void {
		this.readyState = 2;
	}

	emit(name: string, data: unknown, id?: number): void {
		if (this.readyState === 2) return;
		if (id !== undefined) this.lastEventId = String(id);
		const event = {
			type: name,
			data: JSON.stringify(data),
			lastEventId: this.lastEventId,
		} as MessageEvent;
		for (const listener of this.listeners.get(name) ?? []) listener(event);
	}

	/** A connection lost, which the browser retries, or an answer that was not a stream. */
	fail(how: "lost" | "refused"): void {
		this.readyState = how === "lost" ? 0 : 2;
		for (const listener of this.listeners.get("error") ?? []) listener({} as MessageEvent);
		if (how === "lost") this.readyState = 1;
	}

	/** One text part given from the start, up to `text`, as after every connect. */
	replay(text: string): void {
		this.emit("partReset", { from: 0 });
		this.emit("partStart", { index: 0, part: { type: "text", id: "p0" } });
		this.emit("partDelta", { id: "p0", text });
	}

	delta(text: string, id: number): void {
		this.emit("partDelta", { id: "p0", text }, id);
	}
}
