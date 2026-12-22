import type { Transport } from "./index";

/** An in-memory Valkey for specs: several transports on one hub deliver to each other, like processes would. */
export class FakeHub {
	readonly transports = new Set<FakeTransport>();
	/** The server's keys, shared by every connection; expiry is kept, not acted on by timers. */
	readonly hashes = new Map<string, { fields: Map<string, string>; expiresAt: number }>();
	publish(channel: string, message: string): void {
		for (const t of this.transports)
			if (t.up && t.channels.has(channel)) t.handler?.(channel, message);
	}
}

export class FakeTransport implements Transport {
	up = false;
	readonly channels = new Set<string>();
	readonly published: Array<[string, string]> = [];
	handler: ((channel: string, message: string) => void) | undefined;
	private states: Array<(up: boolean) => void> = [];
	/** Make every call reject, as a broken connection does. */
	failing = false;

	constructor(readonly hub: FakeHub = new FakeHub()) {
		hub.transports.add(this);
	}

	isUp = () => this.up;
	async publish(channel: string, message: string) {
		if (!this.up || this.failing) throw new Error("down");
		this.published.push([channel, message]);
		this.hub.publish(channel, message);
	}
	async subscribe(channel: string) {
		if (this.failing) throw new Error("down");
		this.channels.add(channel);
	}
	async unsubscribe(channel: string) {
		this.channels.delete(channel);
	}
	async hashSet(key: string, field: string, value: string, ttlMs: number) {
		if (!this.up || this.failing) throw new Error("down");
		const fields = this.live(key)?.fields ?? new Map<string, string>();
		fields.set(field, value);
		this.hub.hashes.set(key, { fields, expiresAt: Date.now() + ttlMs });
	}
	async hashGetAll(key: string) {
		if (!this.up || this.failing) throw new Error("down");
		return Object.fromEntries(this.live(key)?.fields ?? []);
	}
	async hashDelete(key: string, fields?: string[]) {
		if (!this.up || this.failing) throw new Error("down");
		if (!fields) this.hub.hashes.delete(key);
		else for (const field of fields) this.live(key)?.fields.delete(field);
	}
	private live(key: string) {
		const hash = this.hub.hashes.get(key);
		return hash && hash.expiresAt > Date.now() ? hash : undefined;
	}
	onMessage(handler: (channel: string, message: string) => void) {
		this.handler = handler;
	}
	onState(handler: (up: boolean) => void) {
		this.states.push(handler);
	}
	close() {
		this.setUp(false);
	}
	/** The connection comes up or goes down. A reconnect loses the server-side subscriptions. */
	setUp(up: boolean) {
		if (!up) this.channels.clear();
		this.up = up;
		for (const h of this.states) h(up);
	}
}
