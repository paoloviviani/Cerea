/**
 * A stand-in for the Cerea browser extension, for specs: it dials the browser endpoint, speaks
 * the handshake and the pipe (PROTOCOL.md §10.9), and answers enough of Playwright's extension
 * protocol (the browser-level commands and one blank tab) for the pinned Playwright MCP to work.
 */
import { WebSocket } from "ws";
import { BROWSER_EXTENSION_ID } from "#lib/types/browserExtension.ts";

export const EXTENSION_ORIGIN = `chrome-extension://${BROWSER_EXTENSION_ID}`;

type Frame = Record<string, unknown> & { type: string };

export interface FakeExtensionOptions {
	url: string;
	token?: string;
	machineId?: string;
	machineName?: string;
	/** Request headers added to the upgrade, as a proxy in front would. */
	headers?: Record<string, string>;
	/** Answer `open` with `closed`, `unsupported`. */
	unsupported?: boolean;
	/** Answer `open` with `closed`, `error` and this detail: the user stopped browser control. */
	stopped?: string;
}

export class FakeExtension {
	readonly frames: Frame[] = [];
	/** The debugger methods asked for, in order. */
	readonly methods: string[] = [];
	/** The addresses asked for with `Page.navigate`. The load never ends: no lifecycle follows. */
	readonly navigations: string[] = [];
	closeCode: number | null = null;
	closeReason = "";
	readonly ws: WebSocket;
	private waiters: Array<() => void> = [];

	constructor(private readonly options: FakeExtensionOptions) {
		this.ws = new WebSocket(options.url, "pystino-machine.v1", {
			headers: { origin: EXTENSION_ORIGIN, ...options.headers },
		});
		this.ws.on("message", (raw: Buffer | string) => this.onFrame(JSON.parse(raw.toString())));
		this.ws.on("close", (code: number, reason: Buffer) => {
			this.closeCode = code;
			this.closeReason = reason.toString();
			this.wake();
		});
		this.ws.on("error", () => {});
	}

	static async dial(options: FakeExtensionOptions): Promise<FakeExtension> {
		const fake = new FakeExtension(options);
		await new Promise<void>((resolve, reject) => {
			fake.ws.on("open", () => resolve());
			fake.ws.on("error", reject);
		});
		return fake;
	}

	/** Connect, hello, welcome: the whole handshake. */
	static async pair(options: FakeExtensionOptions): Promise<FakeExtension> {
		const fake = await FakeExtension.dial(options);
		fake.connect();
		await fake.waitFor((f) => f.type === "connected");
		fake.hello();
		await fake.waitFor((f) => f.type === "welcome");
		return fake;
	}

	send(frame: unknown): void {
		this.ws.send(JSON.stringify(frame));
	}

	connect(): void {
		this.send({
			type: "connect",
			token: this.options.token ?? "good",
			machineId: this.options.machineId ?? "3f0c8a54-9a43-4d7a-8b0e-2d1f5c6a7b88",
			machineName: this.options.machineName ?? "Chrome on test",
		});
	}

	hello(patch: Record<string, unknown> = {}): void {
		this.send({
			type: "hello",
			protocol: 1,
			agent: { version: "0.0.0", os: "linux", arch: "x64", hostname: "Chrome" },
			backends: [],
			machine: { mode: "connectors", capabilities: { browserPipe: true } },
			...patch,
		});
	}

	async waitFor(match: (frame: Frame) => boolean, timeoutMs = 15_000): Promise<Frame> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const found = this.frames.find(match);
			if (found) return found;
			if (this.closeCode !== null) throw new Error(`closed ${this.closeCode} ${this.closeReason}`);
			if (Date.now() > deadline) {
				throw new Error(`timed out; got ${JSON.stringify(this.frames).slice(0, 2000)}`);
			}
			await new Promise<void>((resolve) => {
				this.waiters.push(resolve);
				setTimeout(resolve, 100);
			});
		}
	}

	async waitForClose(): Promise<number> {
		while (this.closeCode === null) {
			await new Promise<void>((resolve) => {
				this.waiters.push(resolve);
				setTimeout(resolve, 100);
			});
		}
		return this.closeCode;
	}

	/** Keeps reporting what a page with traffic of its own would, until the socket closes. */
	chatter(sessionId: string, everyMs: number): () => void {
		const message = JSON.stringify({
			sessionId: "pw-tab-1",
			method: "Network.dataReceived",
			params: { requestId: "r", timestamp: 1, dataLength: 1, encodedDataLength: 1 },
		});
		const timer = setInterval(() => {
			if (this.ws.readyState === WebSocket.OPEN) {
				this.send({ type: "browser", sessionId, message });
			}
		}, everyMs);
		return () => clearInterval(timer);
	}

	close(): void {
		this.ws.terminate();
	}

	private wake(): void {
		for (const resolve of this.waiters.splice(0)) resolve();
	}

	private onFrame(frame: Frame): void {
		this.frames.push(frame);
		this.wake();
		if (frame.type !== "browser") return;
		const sessionId = frame.sessionId as string;
		if (frame.open) {
			this.send({
				type: "browser",
				sessionId,
				...(this.options.unsupported
					? { closed: { reason: "unsupported", detail: "update the Cerea extension" } }
					: this.options.stopped
						? { closed: { reason: "error", detail: this.options.stopped } }
						: { ready: true }),
			});
		} else if (typeof frame.message === "string") {
			this.answer(sessionId, JSON.parse(frame.message));
		}
	}

	private answer(
		sessionId: string,
		{
			id,
			method,
			params,
			sessionId: tab,
		}: {
			id: number;
			method: string;
			params?: { worldName?: string; url?: string };
			sessionId?: string;
		}
	): void {
		this.methods.push(method);
		if (method === "Page.navigate") this.navigations.push(params?.url ?? "");
		const emit = (message: unknown) =>
			this.send({ type: "browser", sessionId, message: JSON.stringify(message) });
		const target = {
			targetId: "T1",
			type: "page",
			title: "",
			url: "about:blank",
			attached: true,
			browserContextId: "C1",
		};
		const attach = () =>
			emit({
				method: "Target.attachedToTarget",
				params: {
					sessionId: "pw-tab-1",
					targetInfo: { ...target, tabId: 1 },
					waitingForDebugger: false,
				},
			});
		// A frame with a main world and, when asked, Playwright's own.
		const context = (contextId: number, name: string, isDefault: boolean) =>
			emit({
				sessionId: tab,
				method: "Runtime.executionContextCreated",
				params: {
					context: {
						id: contextId,
						origin: "://",
						name,
						uniqueId: String(contextId),
						auxData: { isDefault, type: isDefault ? "default" : "isolated", frameId: "T1" },
					},
				},
			});
		let result: unknown = {};
		if (!tab && method === "Browser.getVersion") {
			result = { protocolVersion: "1.3", product: "Chrome/Extension-Bridge", userAgent: "Fake" };
		} else if (!tab && method === "Target.setAutoAttach") {
			attach();
		} else if (!tab && method === "Target.createTarget") {
			attach();
			result = { targetId: "T1" };
		} else if (method === "Page.getFrameTree") {
			result = {
				frameTree: {
					frame: {
						id: "T1",
						loaderId: "L1",
						url: "about:blank",
						domainAndRegistry: "",
						securityOrigin: "://",
						mimeType: "text/html",
					},
				},
			};
		} else if (method === "Runtime.enable") {
			context(1, "", true);
		} else if (method === "Page.createIsolatedWorld") {
			context(2, params?.worldName ?? "", false);
			result = { executionContextId: 2 };
		} else if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
			result = { result: { type: "string", value: "" } };
		}
		emit({ id, sessionId: tab, result });
	}
}
