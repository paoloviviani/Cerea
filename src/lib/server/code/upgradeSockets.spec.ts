/**
 * What every upgrade on the one seam is held to, over real sockets: an address that cannot be
 * read ends that socket alone, and a handler that fails answers 503 and closes it, with nothing
 * of the query in the log.
 */
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { registerMachineUpgrade } from "#lib/server/code/machineServer.ts";
import { mintTerminalTicket } from "#lib/server/code/terminalTickets.ts";
import { BROWSER_PATH, MACHINE_PATH, TERMINAL_PATH } from "#lib/types/machineProtocol.ts";
import { LIVE_TRANSCRIBE_PATH } from "#lib/types/liveTranscription.ts";
import { TERMINAL_CONNECT_PATH } from "#lib/api/v3/terminalSocket.ts";
import { BROWSER_EXTENSION_ID } from "#lib/types/browserExtension.ts";

vi.mock("#lib/server/code/machineAuth.ts", () => ({
	authenticateMachineRequest: () => {
		throw new Error("machine auth failed");
	},
	authenticateMachineToken: vi.fn(),
}));
vi.mock("#lib/server/liveTranscriptionProxy.ts", () => ({
	handleLiveTranscriptionUpgrade: async () => {
		throw new Error("live failed");
	},
}));

let server: Server;
let port: number;

beforeAll(async () => {
	await ready;
	registerMachineUpgrade();
	const dispatch = (globalThis as Record<symbol, unknown>)[Symbol.for("cerea.machineUpgrade")] as (
		...args: unknown[]
	) => void;
	server = createServer((_req, res) => res.end("ok"));
	server.on("upgrade", dispatch);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** An upgrade request written by hand; answers all that came back before the server closed. */
function upgrade(path: string, headers: string[] = []): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1", () => {
			socket.write(
				[
					`GET ${path} HTTP/1.1`,
					"Host: localhost",
					"Connection: Upgrade",
					"Upgrade: websocket",
					...headers,
					"",
					"",
				].join("\r\n")
			);
		});
		let answer = "";
		socket.on("data", (data) => (answer += data.toString()));
		socket.setTimeout(5_000, () => reject(new Error("never closed")));
		socket.on("close", () => resolve(answer));
		socket.on("error", () => {});
	});
}

describe("the upgrade seam", () => {
	it("ends only the socket of an address that cannot be read", async () => {
		expect(await upgrade("//")).toBe("");
		const res = await fetch(`http://127.0.0.1:${port}/`);
		expect(await res.text()).toBe("ok");
	});

	it.each([
		["machine link", MACHINE_PATH, []],
		["live dictation", LIVE_TRANSCRIBE_PATH, []],
		["terminal", TERMINAL_PATH, ["Origin: https://vitest.invalid"]],
		["terminal (v3)", TERMINAL_CONNECT_PATH, []],
	])("answers 503 when the %s handler fails", async (_name, path, headers) => {
		const ticket = mintTerminalTicket({
			userId: "0".repeat(24),
			// An app's sign-in, whose ticket needs no Origin on the v3 address.
			sessionId: path === TERMINAL_CONNECT_PATH ? `app:${"2".repeat(24)}` : "s",
			deviceId: "1".repeat(24),
			terminalId: "t",
		});
		const failing = vi
			.spyOn(
				path === TERMINAL_CONNECT_PATH ? collections.appSignIns : collections.sessions,
				"findOne"
			)
			.mockRejectedValue(new Error("database gone"));
		const warn = vi.spyOn(logger, "warn");
		try {
			const answer = await upgrade(`${path}?ticket=${ticket}&from=12345`, headers);
			expect(answer).toMatch(/^HTTP\/1\.1 503 /);
			expect(warn).toHaveBeenCalled();
			const logged = JSON.stringify(warn.mock.calls);
			expect(logged).not.toContain(ticket);
			expect(logged).not.toContain("12345");
		} finally {
			failing.mockRestore();
			warn.mockRestore();
		}
	});

	it("still refuses a foreign page at the extension's address", async () => {
		const answer = await upgrade(BROWSER_PATH, [
			`Origin: chrome-extension://x${BROWSER_EXTENSION_ID}`,
		]);
		expect(answer).toMatch(/^HTTP\/1\.1 403 /);
	});
});
