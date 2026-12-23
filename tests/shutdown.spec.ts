/**
 * Stopping the server: after SIGTERM the process must end by itself, soon, whatever it was doing.
 * A second server is started for it (its own port and database, the same build), since the one the
 * other specs share has to stay up.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { BROWSER_EXTENSION_ID } from "../src/lib/types/browserExtension.ts";
import { BROWSER_PATH } from "../src/lib/types/machineProtocol.ts";
import {
	E2E_APP_BASE,
	E2E_APP_PORT,
	E2E_DB_NAME,
	E2E_MONGO_URL,
	expect,
	MOCK_OPENAI_BASE_URL,
	test,
} from "./fixtures";

const PORT = E2E_APP_PORT + 1000;
const DB_NAME = `${E2E_DB_NAME}-shutdown`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

/** An event stream over a kept-alive connection that asks for more once the stream has ended. */
async function eventStream(): Promise<Socket> {
	const socket = connect(PORT, "127.0.0.1");
	socket.on("error", () => undefined);
	const get = (path: string) =>
		`GET ${E2E_APP_BASE}${path} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n\r\n`;
	socket.write(get("/api/v2/generations/live"));
	const [reply] = (await once(socket, "data")) as [Buffer];
	expect(reply.toString()).toContain("text/event-stream");
	socket.on("data", (chunk: Buffer) => {
		// The empty chunk that ends a chunked response.
		if (chunk.toString().endsWith("0\r\n\r\n")) {
			setTimeout(() => socket.write(get("/api/v2/user")), 1_000);
		}
	});
	return socket;
}

/** An open WebSocket whose other end never answers a close, as after a silent network drop. */
async function silentWebSocket(): Promise<Socket> {
	const socket = connect(PORT, "127.0.0.1");
	socket.on("error", () => undefined);
	socket.write(
		[
			`GET ${E2E_APP_BASE}${BROWSER_PATH} HTTP/1.1`,
			`Host: 127.0.0.1:${PORT}`,
			`Origin: chrome-extension://${BROWSER_EXTENSION_ID}`,
			"Connection: Upgrade",
			"Upgrade: websocket",
			"Sec-WebSocket-Version: 13",
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
			"",
			"",
		].join("\r\n")
	);
	const [reply] = (await once(socket, "data")) as [Buffer];
	expect(reply.toString()).toContain("101 Switching Protocols");
	return socket;
}

test.describe("stopping the server", () => {
	test.describe.configure({ timeout: 90_000 });

	let server: ChildProcess | undefined;
	const sockets: Socket[] = [];

	test.afterEach(() => {
		for (const socket of sockets.splice(0)) socket.destroy();
		if (server?.exitCode === null) server.kill("SIGKILL");
	});

	test("it exits by itself, with connections open and another server's migrations to wait for", async ({
		mongoClient,
	}) => {
		// As left by a server that was killed while it migrated.
		const semaphores = mongoClient.db(DB_NAME).collection("semaphores");
		await semaphores.deleteMany({ key: "migration" });
		await semaphores.insertOne({ key: "migration", deleteAt: new Date(Date.now() + 600_000) });

		let log = "";
		server = spawn(process.execPath, ["server.js"], {
			env: {
				PATH: process.env.PATH,
				NODE_ENV: "production",
				HOST: "127.0.0.1",
				PORT: String(PORT),
				LOG_LEVEL: "info",
				PUBLIC_ORIGIN: ORIGIN,
				OPENAI_BASE_URL: MOCK_OPENAI_BASE_URL,
				OPENAI_API_KEY: "e2e-test-key",
				MONGODB_URL: E2E_MONGO_URL,
				MONGODB_DB_NAME: DB_NAME,
				MONGODB_DIRECT_CONNECTION: "true",
				LOCAL_CONNECTORS_ENABLED: "true",
				// Longer than the wait below: the exit must not depend on the drain deadline.
				SHUTDOWN_TIMEOUT: "60",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		server.stdout?.on("data", (chunk) => (log += chunk));
		server.stderr?.on("data", (chunk) => (log += chunk));
		const exited = once(server, "close");

		await expect
			.poll(
				() =>
					fetch(`${ORIGIN}${E2E_APP_BASE}/healthcheck`).then(
						(res) => res.ok,
						() => false
					),
				{ timeout: 45_000 }
			)
			.toBe(true);
		sockets.push(await silentWebSocket(), await eventStream());

		server.kill("SIGTERM");
		const result = await Promise.race([
			exited,
			new Promise((resolve) => setTimeout(() => resolve("still running"), 15_000)),
		]);
		expect(result, log).toEqual([0, null]);
		expect(log).toContain("All exit handlers ran");
	});
});
