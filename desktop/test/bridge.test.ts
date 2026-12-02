import { describe, expect, it } from "vitest";
import {
	whoamiNonce,
	BridgeRouter,
	CdpBridge,
	MAX_DOWNLOAD_BYTES,
	type DownloadEvent,
	type Json,
	type PageTarget,
	type TargetHost,
	type Transport,
} from "../src/main/cdpBridge.ts";
import { Control } from "../src/main/control.ts";

class FakePage implements PageTarget {
	sent: { method: string; params: Json; child?: string }[] = [];
	cbs: ((m: string, p: Json, s?: string) => void)[] = [];
	attached = false;
	constructor(readonly id: string) {}
	async send(method: string, params: Json, child?: string) {
		this.sent.push({ method, params, child });
		return { echoed: method };
	}
	onEvent(cb: (m: string, p: Json, s?: string) => void) {
		this.cbs.push(cb);
		return () => {};
	}
	onDetach() {
		return () => {};
	}
	attach() {
		this.attached = true;
	}
	detach() {
		this.attached = false;
	}
	initialNavigate() {}
	url() {
		return "https://page.example/";
	}
	title() {
		return "Page";
	}
}

class FakeHost implements TargetHost {
	pages = [new FakePage("A")];
	created: ((t: PageTarget) => void)[] = [];
	targets() {
		return this.pages;
	}
	async create() {
		const p = new FakePage(`N${this.pages.length}`);
		this.pages.push(p);
		return p;
	}
	close(id: string) {
		this.pages = this.pages.filter((p) => p.id !== id);
	}
	activated: string[] = [];
	activate(id: string) {
		this.activated.push(id);
	}
	onTargetCreated(cb: (t: PageTarget) => void) {
		this.created.push(cb);
		return () => {};
	}
	onTargetDestroyed() {
		return () => {};
	}
	downloadDirs: (string | null)[] = [];
	setDownloadDir(dir: string | null) {
		this.downloadDirs.push(dir);
	}
	crashed: ((id: string) => void)[] = [];
	onTargetCrashed(cb: (id: string) => void) {
		this.crashed.push(cb);
		return () => {};
	}
	cancelled: string[] = [];
	cancelDownload(guid: string) {
		this.cancelled.push(guid);
	}
	downloadCbs: ((d: DownloadEvent) => void)[] = [];
	onDownload(cb: (d: DownloadEvent) => void) {
		this.downloadCbs.push(cb);
		return () => {};
	}
	bounds() {
		return { left: 0, top: 0, width: 800, height: 600 };
	}
}

function rig() {
	const host = new FakeHost();
	const control = new Control();
	const bridge = new CdpBridge(host, control);
	const out: Json[] = [];
	let recv: (d: string) => void = () => {};
	const transport: Transport = {
		send: (d) => out.push(JSON.parse(d)),
		onMessage: (cb) => (recv = cb),
		onClose: () => {},
		close: () => {},
	};
	bridge.connect(transport);
	let id = 0;
	const call = async (method: string, params: Json = {}, sessionId?: string) => {
		const mine = ++id;
		recv(JSON.stringify({ id: mine, method, params, ...(sessionId ? { sessionId } : {}) }));
		for (let i = 0; i < 50; i++) {
			await new Promise((r) => setTimeout(r, 2));
			const r = out.find((m) => m.id === mine);
			if (r) return r;
		}
		throw new Error("no reply");
	};
	return { host, control, call, out };
}

describe("CDP bridge", () => {
	it("only attaches to the pages the host lists", async () => {
		const { call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const attached = out.filter((m) => m.method === "Target.attachedToTarget");
		expect(attached).toHaveLength(1);
		expect((attached[0].params as { targetInfo: { targetId: string } }).targetInfo.targetId).toBe(
			"A"
		);
	});

	it("forwards a page-level command to its page and refuses unknown sessions", async () => {
		const { host, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		const ok = await call("Runtime.evaluate", { expression: "1" }, sid);
		expect(ok.result).toEqual({ echoed: "Runtime.evaluate" });
		expect(host.pages[0].sent.at(-1)!.method).toBe("Runtime.evaluate");
		const bad = await call("Runtime.evaluate", {}, "not-a-session");
		expect((bad.error as { message: string }).message).toMatch(/No session/);
	});

	it("has no way to make or drop browser contexts, nor to run browser-wide commands", async () => {
		const { call } = rig();
		for (const m of [
			"Target.createBrowserContext",
			"Target.disposeBrowserContext",
			"Browser.crash",
			"SystemInfo.getInfo",
			"Storage.getCookies",
			"Network.getAllCookies",
		]) {
			expect((await call(m)).error, m).toBeTruthy();
		}
	});

	it("cannot close a target the host does not list", async () => {
		const { call } = rig();
		const r = await call("Target.closeTarget", { targetId: "cerea-window" });
		expect((r.error as { message: string }).message).toMatch(/No target/);
	});

	it("has no session for the runtime while the user has taken over, and a fresh one after", async () => {
		const { control, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		control.set("user");
		expect(
			((await call("Input.dispatchMouseEvent", {}, sid)).error as { message: string }).message
		).toMatch(/No session/);
		control.set("agent");
		const sid2 = (
			out.filter((m) => m.method === "Target.attachedToTarget").at(-1)!.params as {
				sessionId: string;
			}
		).sessionId;
		expect(sid2).not.toBe(sid);
		expect((await call("Input.dispatchMouseEvent", {}, sid2)).result).toBeTruthy();
	});

	it("answers a new page's start only after its blank first navigation has finished", async () => {
		const { host, call, out } = rig();
		const events: string[] = [];
		const made = new FakePage("N9");
		made.initialNavigate = () =>
			new Promise<void>((resolve) =>
				setTimeout(() => {
					events.push("navigation finished");
					resolve();
				}, 40)
			);
		host.create = async () => made;
		const created = await call("Target.createTarget", { url: "about:blank" });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		expect(created.result).toBeTruthy();
		const reply = call("Runtime.runIfWaitingForDebugger", {}, sid);
		void reply.then(() => events.push("replied"));
		await reply;
		expect(events).toEqual(["navigation finished", "replied"]);
	});

	it("starts a new page's navigation only after the setup commands sent with its start are answered", async () => {
		const { host, call, out } = rig();
		const events: string[] = [];
		const made = new FakePage("N10");
		const release: (() => void)[] = [];
		made.send = (method: string) => {
			events.push(`send ${method}`);
			return new Promise((resolve) =>
				release.push(() => {
					events.push(`answered ${method}`);
					resolve({ echoed: method });
				})
			);
		};
		made.initialNavigate = () => {
			events.push("navigate");
		};
		host.create = async () => made;
		await call("Target.createTarget", { url: "about:blank" });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		// Playwright's order, all at once
		const a = call("Emulation.setFocusEmulationEnabled", { enabled: true }, sid);
		const b = call("Emulation.setEmulatedMedia", { media: "" }, sid);
		const start = call("Runtime.runIfWaitingForDebugger", {}, sid);
		void start.then(() => events.push("started"));
		await new Promise((r) => setTimeout(r, 30));
		expect(events).not.toContain("navigate");
		release[0]();
		await a;
		await new Promise((r) => setTimeout(r, 10));
		expect(events).not.toContain("navigate"); // one is still unanswered
		release[1]();
		await Promise.all([b, start]);
		expect(events.indexOf("navigate")).toBeGreaterThan(
			events.indexOf("answered Emulation.setEmulatedMedia")
		);
		expect(events.at(-1)).toBe("started");
	});

	it("does not wait for a failed setup command", async () => {
		const { host, call, out } = rig();
		const events: string[] = [];
		const made = new FakePage("N11");
		made.send = async (method: string) => {
			if (method === "Emulation.setEmulatedMedia") throw new Error("boom");
			return { echoed: method };
		};
		made.initialNavigate = () => {
			events.push("navigate");
		};
		host.create = async () => made;
		await call("Target.createTarget", { url: "about:blank" });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		const bad = call("Emulation.setEmulatedMedia", { media: "" }, sid);
		const start = call("Runtime.runIfWaitingForDebugger", {}, sid);
		expect(((await bad).error as { message: string }).message).toBe("boom");
		expect((await start).result).toEqual({});
		expect(events).toEqual(["navigate"]);
	});

	it("refuses Page.bringToFront while the browser panel is not showing", async () => {
		const { control, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		control.panelShowing = () => false;
		expect(
			((await call("Page.bringToFront", {}, sid)).error as { message: string }).message
		).toMatch(/not showing/);
		control.panelShowing = () => true;
		expect((await call("Page.bringToFront", {}, sid)).result).toBeTruthy();
	});

	it("creates pages through the host", async () => {
		const { host, call } = rig();
		const r = await call("Target.createTarget", { url: "about:blank" });
		expect((r.result as { targetId: string }).targetId).toBe("N1");
		expect(host.pages).toHaveLength(2);
	});

	it("refuses Target.* on a page session, so no other web contents can be listed or attached", async () => {
		const { call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		for (const [m, params] of [
			["Target.getTargets", {}],
			["Target.attachToTarget", { targetId: "ui", flatten: true }],
			["Target.setDiscoverTargets", { discover: true }],
			["Target.createTarget", { url: "about:blank" }],
			["Target.closeTarget", { targetId: "ui" }],
			["Browser.close", {}],
			["Storage.getCookies", {}],
			["SystemInfo.getInfo", {}],
			["IO.read", { handle: "x" }],
			["Tracing.start", {}],
			["Debugger.enable", {}],
			["DOM.setFileInputFiles", { files: ["/etc/passwd"] }],
		] as const) {
			const r = await call(m, params as never, sid);
			expect((r.error as { message: string } | undefined)?.message, m).toMatch(/not available/);
		}
		// what a page does need still passes
		for (const m of [
			"Page.enable",
			"Runtime.evaluate",
			"Input.dispatchMouseEvent",
			"Fetch.enable",
			"Target.setAutoAttach",
		]) {
			expect((await call(m, {}, sid)).result, m).toBeTruthy();
		}
	});

	it("refuses what would hand the page a local file: file inputs, file drops, file info", async () => {
		const { call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		const drop = (data: unknown) =>
			call("Input.dispatchDragEvent", { type: "drop", x: 1, y: 1, data }, sid);
		expect(
			((await drop({ items: [], files: ["/etc/passwd"] })).error as { message: string }).message
		).toMatch(/Dropping files/);
		expect(
			((await drop({ items: [], files: "/etc/passwd" })).error as { message: string }).message
		).toMatch(/Dropping files/);
		expect(
			(await drop({ items: [{ mimeType: "text/plain", data: "hi" }], files: [] })).result
		).toBeTruthy();
		expect((await drop({ items: [] })).result).toBeTruthy();
		expect(
			((await call("DOM.getFileInfo", { objectId: "x" }, sid)).error as { message: string }).message
		).toMatch(/not available/);
	});

	it("lists nothing, attaches nothing and activates nothing while the user drives", async () => {
		const { control, call, host, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		expect(
			((await call("Target.getTargets")).result as { targetInfos: unknown[] }).targetInfos
		).toHaveLength(1);
		control.set("user");
		expect(
			((await call("Target.getTargets")).result as { targetInfos: unknown[] }).targetInfos
		).toEqual([]);
		for (const m of [
			"Target.setAutoAttach",
			"Target.activateTarget",
			"Target.createTarget",
			"Target.closeTarget",
		]) {
			expect(
				(
					(
						await call(m, {
							autoAttach: true,
							waitForDebuggerOnStart: true,
							targetId: "A",
							url: "about:blank",
						})
					).error as { message: string }
				)?.message,
				m
			).toMatch(/taken over/);
		}
		const before = out.length;
		host.created.forEach((cb) => cb(host.pages[0]));
		expect(out.length).toBe(before);
	});

	it("does not forward an event of a child session it never registered", async () => {
		const { host, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		host.pages[0].cbs.forEach((cb) =>
			cb("Runtime.consoleAPICalled", { type: "log" }, "unregistered")
		);
		expect(out.some((m) => m.method === "Runtime.consoleAPICalled")).toBe(false);
	});

	it("accepts a download directory only if it is a scratch directory the runtime made", async () => {
		const { mkdtempSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { call } = rig();
		const set = (downloadPath: string) =>
			call("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath });
		const pw = mkdtempSync(join(tmpdir(), "playwright-artifacts-"));
		const cb = mkdtempSync(join(tmpdir(), "cerea-browser-"));
		expect((await set(pw)).result).toBeTruthy();
		expect((await set(cb)).result).toBeTruthy();
		for (const bad of [
			"/home/u/.ssh",
			"/tmp",
			"/tmp/other",
			"/tmp/playwright-artifacts-x/../../etc",
			"relative/playwright-artifacts-x",
			"/tmp/a/playwright-artifacts-x",
			"/etc/cerea-browser-1",
			"/tmp/playwright-artifacts-doesnotexist",
		]) {
			expect(((await set(bad)).error as { message: string } | undefined)?.message, bad).toMatch(
				/not allowed/
			);
		}
	});

	it("registers a child session only for a frame or worker of a panel page", async () => {
		const { host, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		const page = host.pages[0];
		const emit = (params: Json, child?: string) =>
			page.cbs.forEach((cb) => cb("Target.attachedToTarget", params, child));
		// a page-type target attached under this page (what Target.attachToTarget would have made) is dropped and detached
		emit({ sessionId: "evil", targetInfo: { type: "page", targetId: "ui" } });
		expect(
			out.some((m) => (m.params as { sessionId?: string } | undefined)?.sessionId === "evil")
		).toBe(false);
		expect(
			page.sent.some(
				(x) =>
					x.method === "Target.detachFromTarget" &&
					(x.params as { sessionId: string }).sessionId === "evil"
			)
		).toBe(true);
		expect(
			(await call("Runtime.evaluate", { expression: "window.cerea" }, "evil")).error
		).toBeTruthy();
		// an iframe is registered, and commands on it are filtered like the page's
		emit({ sessionId: "frame1", targetInfo: { type: "iframe", targetId: "f" } });
		expect(
			out.some((m) => (m.params as { sessionId?: string } | undefined)?.sessionId === "frame1")
		).toBe(true);
		expect((await call("Runtime.enable", {}, "frame1")).result).toBeTruthy();
		expect(page.sent.at(-1)!.child).toBe("frame1");
		expect(
			((await call("Target.getTargets", {}, "frame1")).error as { message: string }).message
		).toMatch(/not available/);
		// a page's Target.* events other than attach and detach never reach the runtime
		page.cbs.forEach((cb) => cb("Target.targetCreated", { targetInfo: { targetId: "ui" } }));
		expect(out.some((m) => m.method === "Target.targetCreated")).toBe(false);
	});

	it("opens only web pages: navigation and createTarget are checked", async () => {
		const { call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		for (const url of [
			"file:///etc/hostname",
			"javascript:1",
			"chrome://gpu",
			"data:text/html,x",
		]) {
			expect(
				((await call("Page.navigate", { url }, sid)).error as { message: string }).message,
				url
			).toMatch(/Only web pages/);
			expect(
				((await call("Target.createTarget", { url })).error as { message: string }).message,
				url
			).toMatch(/Only web pages/);
		}
		expect((await call("Page.navigate", { url: "https://a.example/" }, sid)).result).toBeTruthy();
	});

	it("cuts the runtime off while the user drives, and attaches again on hand-back", async () => {
		const { host, control, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		const page = host.pages[0];
		control.set("user");
		expect(
			out.some(
				(m) =>
					m.method === "Target.detachedFromTarget" &&
					(m.params as { sessionId: string }).sessionId === sid
			)
		).toBe(true);
		expect(page.attached).toBe(false);
		// events of what the user does are not forwarded, and a new tab is not attached
		const before = out.length;
		page.cbs.forEach((cb) =>
			cb("Network.requestWillBeSent", { request: { url: "https://private.example/" } })
		);
		const fresh = await host.create();
		host.created.forEach((cb) => cb(fresh));
		expect(out.length).toBe(before);
		expect(fresh.attached).toBe(false);
		expect(
			((await call("Runtime.evaluate", {}, sid)).error as { message: string }).message
		).toMatch(/No session/);
		control.set("agent");
		const attached = out.filter((m) => m.method === "Target.attachedToTarget");
		expect(attached.length).toBe(3); // the first one, and both tabs again
		expect(page.attached).toBe(true);
	});
});

describe("a page whose renderer died", () => {
	it("tells the runtime the page crashed, ends its session, and attaches again when the tab is reloaded", async () => {
		const { host, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const session = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		for (const cb of host.crashed) cb("A");
		const crashAt = out.findIndex((m) => m.method === "Inspector.targetCrashed");
		expect(crashAt).toBeGreaterThan(-1);
		expect(out[crashAt].sessionId).toBe(session);
		// the crash comes before the session ends, so the runtime reads it as a crash and not as a close
		expect(out.findIndex((m) => m.method === "Target.detachedFromTarget")).toBeGreaterThan(crashAt);
		expect(host.pages[0].attached).toBe(false);
		// a command for the dead session is answered with an error at once (no hang)
		const reply = await call("Runtime.evaluate", { expression: "1" }, session);
		expect((reply.error as { message: string }).message).toMatch(/No session/);
		// the reloaded tab is announced again, as a new session
		for (const cb of host.created) cb(host.pages[0]);
		const attached = out.filter((m) => m.method === "Target.attachedToTarget");
		expect(attached).toHaveLength(2);
		expect((attached[1].params as { sessionId: string }).sessionId).not.toBe(session);
	});

	it("is a no-op while the user drives (the runtime has no session on the page)", async () => {
		const { host, control, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		control.set("user");
		const before = out.length;
		for (const cb of host.crashed) cb("A");
		expect(out.slice(before).filter((m) => m.method === "Inspector.targetCrashed")).toEqual([]);
	});
});

describe("who are you", () => {
	it("tells the runtime which panel tab a session is, and never forwards an answer into the page", async () => {
		const { host, control, call, out } = rig();
		const answers: string[] = [];
		control.onIdentify((n, id) => answers.push(`${n}=${id}`));
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const session = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		await call("Runtime.evaluate", { expression: '"cerea-whoami:AbC123xyz_-"' }, session);
		await call(
			"Runtime.callFunctionOn",
			{
				functionDeclaration: "function(){}",
				arguments: [{ value: false }, { value: '"cerea-whoami:Zzzzzzzz9"' }],
			},
			session
		);
		expect(answers).toEqual(["AbC123xyz_-=A", "Zzzzzzzz9=A"]);
		// the page itself is the one that evaluates the (harmless) string; no id is written into it
		expect(JSON.stringify(host.pages[0].sent)).not.toContain('"A"');
	});

	it("only a bare marker string counts, not one buried in other code or a long text", () => {
		const ok = '"cerea-whoami:abcdefgh1"';
		expect(whoamiNonce("Runtime.evaluate", { expression: ok })).toBe("abcdefgh1");
		expect(whoamiNonce("Runtime.evaluate", { expression: `${ok}\n//# sourceURL=x` })).toBe(
			"abcdefgh1"
		);
		expect(whoamiNonce("Runtime.evaluate", { expression: `fetch('/x');${ok}` })).toBeUndefined();
		expect(whoamiNonce("Runtime.evaluate", { expression: '"cerea-whoami:short"' })).toBeUndefined();
		expect(
			whoamiNonce("Runtime.evaluate", { expression: `${ok}${" ".repeat(300)}` })
		).toBeUndefined();
		expect(whoamiNonce("Page.navigate", { expression: ok })).toBeUndefined();
	});
});

describe("a profile switch mid-session", () => {
	const pair = () => {
		const host = new FakeHost();
		const bridge = new CdpBridge(host, new Control());
		return { host, bridge };
	};
	const transport = () => {
		const out: Json[] = [];
		let recv: (d: string) => void = () => {};
		let closed = false;
		const t: Transport = {
			send: (d) => out.push(JSON.parse(d)),
			onMessage: (cb) => (recv = cb),
			onClose: () => {},
			close: () => {
				closed = true;
			},
		};
		return { t, out, recv: (m: object) => recv(JSON.stringify(m)), isClosed: () => closed };
	};

	it("cuts the old connection off, and a command with the old session id lands nowhere in the new profile", async () => {
		const a = pair();
		const b = pair();
		const router = new BridgeRouter();
		router.set(a.bridge);
		const c1 = transport();
		router.connect(c1.t);
		c1.recv({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
		await new Promise((r) => setTimeout(r, 10));
		const old = (
			c1.out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		// the switch: nothing is reachable between the old panel and the new one
		router.set(undefined);
		expect(c1.isClosed()).toBe(true);
		expect(a.host.pages[0].attached).toBe(false);
		const during = transport();
		router.connect(during.t);
		expect(during.isClosed()).toBe(true);
		router.set(b.bridge);
		// the runtime reconnects to the new profile's panel; the old session id means nothing there
		const c2 = transport();
		router.connect(c2.t);
		c2.recv({ id: 1, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: old });
		await new Promise((r) => setTimeout(r, 10));
		expect((c2.out.find((m) => m.id === 1)!.error as { message: string }).message).toMatch(
			/No session/
		);
		expect(b.host.pages[0].sent).toEqual([]);
		expect(a.host.pages[0].sent).toEqual([]);
	});
});

describe("two runtimes on one panel", () => {
	const fakeTransport = () => {
		const closed: (string | undefined)[] = [];
		const t: Transport = {
			send: () => {},
			onMessage: () => {},
			onClose: () => {},
			close: (reason) => void closed.push(reason),
		};
		return { t, closed };
	};

	it("a newcomer replaces an idle runtime, and is refused while a task is running", () => {
		const control = new Control();
		const bridge = new CdpBridge(new FakeHost(), control);
		const first = fakeTransport();
		bridge.connect(first.t);
		// no task: replaced, as always
		const second = fakeTransport();
		bridge.connect(second.t);
		expect(second.closed).toEqual([]);
		// a task is running on the second
		control.activity();
		const third = fakeTransport();
		bridge.connect(third.t);
		expect(third.closed).toEqual(["Another task is using this browser."]);
		expect(second.closed).toEqual([]);
		// a refused galopin runtime is not noted: it is not the window browser's runtime
		expect(control.recentlyRefused(1000)).toBe(false);
		// the app's own window runtime, refused the same way, is noted so it can say why it got nothing
		const own = fakeTransport();
		bridge.connect(own.t, true);
		expect(own.closed).toEqual(["Another task is using this browser."]);
		expect(control.recentlyRefused(1000)).toBe(true);
	});

	it("the window browser's own touch does not make its runtime a newcomer to refuse", () => {
		const control = new Control();
		const bridge = new CdpBridge(new FakeHost(), control);
		const galopin = fakeTransport();
		bridge.connect(galopin.t);
		// the app's first call of a task: a sign of life that opens the panel, before any command
		control.touch();
		const own = fakeTransport();
		bridge.connect(own.t);
		expect(own.closed).toEqual([]);
		expect(control.recentlyRefused(1000)).toBe(false);
	});

	it("shows the page the runtime makes, so it has a viewport to click in", async () => {
		const { host, call } = rig();
		const made = await call("Target.createTarget", { url: "about:blank" });
		const targetId = (made.result as { targetId: string }).targetId;
		expect(host.activated).toEqual([targetId]);
		// A tab that was only listed or attached is not brought forward.
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		expect(host.activated).toEqual([targetId]);
	});

	it("tells the runtime about a download: when it starts, how far it is, and that it is done", async () => {
		const { host, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		await call("Browser.setDownloadBehavior", { behavior: "deny" });
		expect(host.downloadDirs.at(-1)).toBeNull();
		let report: (
			received: number,
			total: number,
			state: "inProgress" | "completed" | "canceled"
		) => void = () => {};
		for (const cb of host.downloadCbs) {
			cb({
				guid: "g1",
				url: "https://site.example/invoice.pdf",
				suggestedFilename: "invoice.pdf",
				frameId: "F1",
				progress: (cb2) => {
					report = cb2;
				},
			});
		}
		report(10, 100, "inProgress");
		report(100, 100, "completed");
		const events = out.filter(
			(m) => typeof m.method === "string" && m.method.startsWith("Browser.download")
		);
		expect(events).toEqual([
			{
				method: "Browser.downloadWillBegin",
				params: {
					frameId: "F1",
					guid: "g1",
					url: "https://site.example/invoice.pdf",
					suggestedFilename: "invoice.pdf",
				},
			},
			{
				method: "Browser.downloadProgress",
				params: { guid: "g1", totalBytes: 100, receivedBytes: 10, state: "inProgress" },
			},
			{
				method: "Browser.downloadProgress",
				params: { guid: "g1", totalBytes: 100, receivedBytes: 100, state: "completed" },
			},
		]);
	});

	it("cancels a download the runtime asks to cancel, and one that passes the app's own ceiling", async () => {
		const { host, call } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		await call("Browser.cancelDownload", { guid: "g1", browserContextId: "x" });
		expect(host.cancelled).toEqual(["g1"]);
		let report: (
			received: number,
			total: number,
			state: "inProgress" | "completed" | "canceled"
		) => void = () => {};
		for (const cb of host.downloadCbs) {
			cb({
				guid: "g2",
				url: "https://site.example/endless",
				suggestedFilename: "endless.bin",
				frameId: "F1",
				progress: (cb2) => {
					report = cb2;
				},
			});
		}
		report(10, 0, "inProgress");
		expect(host.cancelled).toEqual(["g1"]);
		// An endless stream (no announced size) is stopped when what arrived passes 1 GiB.
		report(MAX_DOWNLOAD_BYTES + 1, 0, "inProgress");
		expect(host.cancelled).toEqual(["g1", "g2"]);
	});

	it("hands a page a file only if it is the runtime's own staged upload copy", async () => {
		const { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { host, call, out } = rig();
		await call("Target.setAutoAttach", { autoAttach: true, flatten: true });
		const sid = (
			out.find((m) => m.method === "Target.attachedToTarget")!.params as { sessionId: string }
		).sessionId;
		const root = mkdtempSync(join(tmpdir(), "cerea-browser-"));
		const staged = join(root, "upload-1");
		mkdirSync(staged, { mode: 0o700 });
		const good = join(staged, "invoice.pdf");
		writeFileSync(good, "%PDF", { mode: 0o600 });
		const set = (files: unknown) => call("DOM.setFileInputFiles", { files, objectId: "o" }, sid);
		const ok = await set([good]);
		expect(ok.result).toEqual({ echoed: "DOM.setFileInputFiles" });
		expect(host.pages[0].sent.at(-1)!.method).toBe("DOM.setFileInputFiles");
		// clearing the field names no file
		expect((await set([])).result).toBeTruthy();

		// a link inside the staging folder, to a file the user owns elsewhere
		const secret = join(root, "secret.txt");
		writeFileSync(secret, "s");
		symlinkSync(secret, join(staged, "link.pdf"));
		// not staged: directly in the private folder, under another name, in Playwright's folder
		const other = mkdtempSync(join(tmpdir(), "playwright-artifacts-"));
		mkdirSync(join(other, "upload-1"), { mode: 0o700 });
		writeFileSync(join(other, "upload-1", "x.pdf"), "x");
		const outside = mkdtempSync(join(tmpdir(), "not-cerea-"));
		mkdirSync(join(outside, "upload-1"), { mode: 0o700 });
		writeFileSync(join(outside, "upload-1", "x.pdf"), "x");
		mkdirSync(join(root, "other-1"), { mode: 0o700 });
		writeFileSync(join(root, "other-1", "x.pdf"), "x");
		for (const bad of [
			"/etc/hostname",
			secret,
			join(staged, "link.pdf"),
			join(staged, "missing.pdf"),
			join(other, "upload-1", "x.pdf"),
			join(outside, "upload-1", "x.pdf"),
			join(root, "other-1", "x.pdf"),
			`${staged}/../upload-1/invoice.pdf`,
			"upload-1/invoice.pdf",
			staged,
		]) {
			const refused = await set([good, bad]);
			expect((refused.error as { message: string } | undefined)?.message, bad).toMatch(
				/not available here/
			);
		}
		const count = host.pages[0].sent.filter((x) => x.method === "DOM.setFileInputFiles").length;
		expect((await set("/etc/hostname")).error).toBeTruthy();
		expect(host.pages[0].sent.filter((x) => x.method === "DOM.setFileInputFiles")).toHaveLength(
			count
		);
		// the page-wide chooser interception is the runtime's to switch on
		const intercept = await call("Page.setInterceptFileChooserDialog", { enabled: true }, sid);
		expect(intercept.result).toBeTruthy();
		// a drop that carries files stays refused
		const drop = await call(
			"Input.dispatchDragEvent",
			{ type: "drop", x: 1, y: 1, data: { items: [], files: [good] } },
			sid
		);
		expect((drop.error as { message: string }).message).toMatch(/Dropping files/);
	});
});
