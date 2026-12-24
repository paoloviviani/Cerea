/** For the specs of `/api/v3/agents`: fake computers over a real WebSocket, and calls to the routes. */
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocketServer } from "ws";
import type { RequestHandler } from "@sveltejs/kit";
import { collections } from "#lib/server/database.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import { confirmPendingDevice } from "#lib/server/code/deviceActions.ts";
import type { TestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { FakeMachine, type FakeMachineOptions } from "../../../../../../tests/fake-machine";
import { appToken, call } from "./apiHarness.ts";
import { apiRouteEntry } from "../route.ts";

export type Caller = Parameters<typeof call>[1];

export async function fakeComputers() {
	const principals = new Map<string, Parameters<typeof acceptMachineConnection>[2]>();
	const open: FakeMachine[] = [];
	const wss = new WebSocketServer({ noServer: true });
	const server = createServer();
	server.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			const principal = principals.get(String(req.headers["x-test-machine"]));
			if (principal) acceptMachineConnection(ws, req, principal, "test-token");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;

	return {
		/** A confirmed computer of `user`'s with one folder and one session. */
		async machine(
			user: TestUser,
			options: FakeMachineOptions = {},
			/** What it answers from its first moment on. */
			setup?: (m: FakeMachine) => void
		) {
			const id = randomUUID();
			principals.set(id, {
				userId: user.user._id,
				sub: user.user.hfUserId,
				iss: "http://fake-issuer.invalid",
				exp: Math.floor(Date.now() / 1000) + 3600,
				machineId: id,
				machineName: "Fake",
			});
			const connect = async (prepare?: (m: FakeMachine) => void) => {
				const m = new FakeMachine(
					`ws://127.0.0.1:${port}/api/v2/code/machine`,
					{ "x-test-machine": id },
					options
				);
				prepare?.(m);
				open.push(m);
				const { deviceId } = await m.hello();
				return { m, deviceId };
			};
			const { m, deviceId } = await connect(setup);
			const row = await collections.codeDevices.findOne({ _id: new ObjectId(deviceId) });
			if (row && row.status === "pending") await confirmPendingDevice(row);
			const sessionId = `ses-${deviceId}`;
			if (options.machine?.mode !== "connectors") await m.settled();
			m.model.sessions.push(fakeSession(sessionId));
			/** The same computer on a new connection. */
			const reconnect = async (prepare?: (m: FakeMachine) => void) => (await connect(prepare)).m;
			return { m, deviceId, sessionId, reconnect };
		},
		async closeMachines() {
			for (const m of open.splice(0)) m.close();
			await new Promise((r) => setTimeout(r, 100));
			principals.clear();
		},
		async stop() {
			wss.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

export const fakeSession = (id: string, over: Record<string, unknown> = {}) => ({
	id,
	workspaceId: "ws1",
	backend: "opencode",
	title: `Session ${id}`,
	status: "idle" as const,
	pendingPermissions: 0,
	modeId: null,
	modelId: null,
	permissionMode: "ask" as const,
	parentId: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-02T00:00:00.000Z",
	usage: null,
	...over,
});

/** A call with its input in the body where the entry takes one, else in the query. */
export async function api(handler: RequestHandler, input: Record<string, unknown>, as: Caller) {
	return apiRouteEntry(handler)?.body
		? call(handler, as, { body: input })
		: call(handler, as, {
				query: new URLSearchParams(input as Record<string, string>).toString(),
			});
}

export { appToken };
