/**
 * What the Cerea desktop app is to galopin's Playwright connector: a browser behind a unix socket,
 * and the file that names it (`--connect-file`). Here it is a headless Chromium and a relay. Like the
 * app's bridge, the relay sets the download folder when a client connects, since Playwright MCP,
 * attached to a running browser, does not.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { WebSocket, WebSocketServer } from "ws";

export interface StandInApp {
	/** The file to give `galopin browser setup --connect-file`. */
	connectFile: string;
	stop(): Promise<void>;
}

/** `gone` says why the browser cannot be up, once it cannot: then there is nothing to wait for. */
async function browserEndpoint(profile: string, gone: () => string | undefined): Promise<string> {
	const file = join(profile, "DevToolsActivePort");
	for (let tries = 0; tries < 600; tries++) {
		const why = gone();
		if (why) throw new Error(`the stand-in browser did not start: ${why}`);
		try {
			const [port, path] = readFileSync(file, "utf8").split("\n");
			if (port && path) return `ws://127.0.0.1:${port}${path}`;
		} catch {
			// not written yet
		}
		await new Promise((ok) => setTimeout(ok, 50));
	}
	throw new Error("the stand-in browser did not start");
}

/** `stateDir` is galopin's: downloads go where the app puts them, under its browser output folder. */
export async function startStandInApp(stateDir: string): Promise<StandInApp> {
	// A short path: a unix socket's is limited to about 100 bytes.
	const dir = mkdtempSync(join(tmpdir(), "app-"));
	const profile = join(dir, "profile");
	const downloads = join(stateDir, "browser", "playwright-out", "traces");
	mkdirSync(downloads, { recursive: true, mode: 0o700 });

	const browser = spawn(
		chromium.executablePath(),
		[
			"--headless=new",
			"--no-sandbox",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"about:blank",
		],
		{ stdio: "ignore" }
	);
	let gone: string | undefined;
	const exited = new Promise<void>((ok) => {
		// A missing executable raises "error", and no "exit"; unhandled, it would end the whole run.
		browser.on("error", (error) => {
			gone = `${error.message} (install it with "npx playwright install chromium")`;
			ok();
		});
		browser.on("exit", (code, signal) => {
			gone ??= `it exited at once (${signal ?? `code ${code}`})`;
			ok();
		});
	});
	const upstream = await browserEndpoint(profile, () => gone).catch((error: unknown) => {
		browser.kill();
		rmSync(dir, { recursive: true, force: true });
		throw error;
	});

	const server = createServer();
	const relay = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
	const clients = new Set<WebSocket>();
	const relayTo = (client: WebSocket) => {
		clients.add(client);
		const target = new WebSocket(upstream, { maxPayload: 256 * 1024 * 1024 });
		const early: string[] = [];
		const own = -1;
		client.on("message", (data) => {
			if (target.readyState === WebSocket.OPEN) target.send(String(data));
			else early.push(String(data));
		});
		target.on("open", () => {
			target.send(
				JSON.stringify({
					id: own,
					method: "Browser.setDownloadBehavior",
					params: { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true },
				})
			);
			for (const message of early.splice(0)) target.send(message);
		});
		target.on("message", (data) => {
			const message = String(data);
			if (!message.startsWith(`{"id":${own},`)) client.send(message);
		});
		client.on("close", () => target.close());
		target.on("close", () => client.close());
		target.on("error", () => client.close());
		client.on("error", () => target.close());
	};
	// A socket that errors is dropped: an unhandled "error" would end the whole run.
	server.on("upgrade", (req, socket, head) => {
		socket.on("error", () => socket.destroy());
		relay.handleUpgrade(req, socket, head, relayTo);
	});
	const socket = join(dir, "bridge.sock");
	await new Promise<void>((ok, failed) => {
		server.once("error", failed);
		server.listen(socket, ok);
	});
	const connectFile = join(dir, "cdp-endpoint");
	writeFileSync(connectFile, `ws+unix://${socket}:/cdp/${randomUUID()}\n`, { mode: 0o600 });

	return {
		connectFile,
		stop: async () => {
			for (const client of clients) client.terminate();
			server.close();
			// Asked to close, not killed: the browser then ends its own child processes before it exits,
			// and nothing is still writing to the profile when it is removed.
			const control = new WebSocket(upstream);
			control.on("open", () => control.send(JSON.stringify({ id: 1, method: "Browser.close" })));
			// A browser that cannot be asked (gone already, or not answering) is killed.
			control.on("error", () => browser.kill());
			await exited;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
