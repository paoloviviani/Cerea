declare module "*.ttf" {
	const value: ArrayBuffer;
	export default value;
}

/**
 * A minimal shape for the `ws` package's server-side API — `@types/ws` is not
 * vendored in this environment (node_modules is a shared, read-only symlink;
 * see AGENTS.md), so this covers exactly what the machine link
 * (`#lib/server/code/machine*.ts`) actually calls.
 */
declare module "ws" {
	import type { IncomingMessage } from "node:http";
	import type { Duplex } from "node:stream";
	import type { EventEmitter } from "node:events";

	export interface WebSocketClientOptions {
		headers?: Record<string, string>;
		maxPayload?: number;
		handshakeTimeout?: number;
	}

	export class WebSocket extends EventEmitter {
		constructor(
			address: string,
			protocolsOrOptions?: string | string[] | WebSocketClientOptions,
			options?: WebSocketClientOptions
		);
		/** The subprotocol the server chose ("" when none). */
		readonly protocol: string;
		readonly readyState: number;
		static readonly CONNECTING: number;
		static readonly OPEN: number;
		readonly bufferedAmount: number;
		readonly CONNECTING: number;
		readonly OPEN: number;
		readonly CLOSING: number;
		readonly CLOSED: number;
		binaryType: string;
		send(data: string | Buffer): void;
		close(code?: number, reason?: string): void;
		terminate(): void;
		ping(): void;
		on(event: "open", listener: () => void): this;
		on(event: "message", listener: (data: Buffer | string, isBinary: boolean) => void): this;
		on(event: "pong", listener: (data: Buffer) => void): this;
		on(event: "close", listener: (code: number, reason: Buffer) => void): this;
		on(event: "error", listener: (err: Error) => void): this;
		// `res` is Node's own `http.IncomingMessage` on this event, but only
		// `statusCode` is used anywhere this shim's callers read it from.
		on(
			event: "unexpected-response",
			listener: (req: unknown, res: { statusCode?: number }) => void
		): this;
		on(event: string, listener: (...args: unknown[]) => void): this;
		off(event: "message", listener: (data: Buffer | string, isBinary: boolean) => void): this;
		off(event: string, listener: (...args: unknown[]) => void): this;
	}

	export class WebSocketServer extends EventEmitter {
		constructor(options: {
			noServer: true;
			maxPayload?: number;
			/** Picks the subprotocol to answer with from the client's list, or `false` for none. */
			handleProtocols?: (protocols: Set<string>) => string | false;
		});
		close(callback?: (err?: Error) => void): void;
		handleUpgrade(
			request: IncomingMessage,
			// Node's own `http.Server` "upgrade" event types this `Duplex`, not
			// the narrower `net.Socket` — matching it here is what lets a real
			// upgrade handler's socket pass straight through untyped.
			socket: Duplex,
			head: Buffer,
			callback: (client: WebSocket, request: IncomingMessage) => void
		): void;
	}
}

// Legacy helpers removed: web search support is deprecated, so we intentionally
// avoid leaking those shapes into the global ambient types.

/** Cerea's version (package.json at build time), inlined by Vite's `define`. */
declare const __APP_VERSION__: string;

/** The last Cerea version that changed galopin (agent/LAST_CHANGED), inlined by Vite's `define`. */
declare const __GALOPIN_LAST_CHANGED__: string;
declare const __APP_BASE__: string;

// SvelteKit 3 still serves the legacy `$env/dynamic/*` modules (deprecated, removed in 4) but no longer
// generates their types.
declare module "$env/dynamic/private" {
	export const env: Record<string, string | undefined>;
}
declare module "$env/dynamic/public" {
	export const env: Record<string, string | undefined>;
}

declare module "*?nodeWorkerSource" {
	const source: string;
	export default source;
}
