/** The panel's list of computers, read from `/api/v3/computers`. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { listDevices } from "#lib/codeApi.ts";
import {
	codeDeviceList,
	dropCodeDevice,
	refreshCodeDevices,
} from "#lib/stores/codeDeviceList.svelte.ts";
import { codeReauth, flagCodeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { ceilingOfPolicy } from "#lib/utils/permissionRules.ts";
import { agentComputer } from "./__tests__/computers.ts";
import { answers, problem, stubFetch } from "./__tests__/fetch.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	resetCodeReauth();
});

describe("listDevices", () => {
	it("reads every page, newest first, without the computers that run no agent", async () => {
		const connectorsOnly = { id: "c", agents: { used: false }, updatedAt: "2026-03-01" };
		const calls = stubFetch(
			answers({ items: [agentComputer("a"), connectorsOnly], nextCursor: "n1" }),
			answers({
				items: [agentComputer("b", { updatedAt: "2026-02-01T00:00:00.000Z" })],
				nextCursor: null,
			})
		);
		const { devices } = await listDevices();
		expect(devices.map((d) => d.id)).toEqual(["b", "a"]);
		expect(calls.map((c) => c.url)).toEqual([
			"/api/v3/computers?include=agents&limit=100",
			"/api/v3/computers?include=agents&limit=100&cursor=n1",
		]);
	});

	it("gives a row what the panel's screens read", async () => {
		stubFetch(
			answers({
				items: [
					agentComputer(
						"a",
						{
							pending: true,
							galopin: {
								version: "1.2.3",
								upgrade: {
									run: {
										state: "done",
										targetVersion: "2.0.0",
										startedAt: "2026-01-01T00:00:00.000Z",
									},
								},
							},
						},
						{
							cloudEnvironmentId: "env",
							web: {
								workspaceRoots: ["/srv"],
								agentContainer: true,
								agentRunMode: "docker",
								agentUpgrade: { inPlace: false, reason: "docker" },
								upgradedVersion: "2.0.0",
							},
						}
					),
				],
				nextCursor: null,
			})
		);
		const [device] = (await listDevices()).devices;
		expect(device).toMatchObject({
			status: "pending",
			agentVersion: "1.2.3",
			agentContainer: true,
			agentRunMode: "docker",
			agentUpgrade: { reason: "docker" },
			upgrade: { state: "done", version: "2.0.0" },
			cloudEnvironmentId: "env",
			credentialState: "ok",
		});
		expect(device.policy.workspaceRoots).toEqual(["/srv"]);
		expect(ceilingOfPolicy(device.policy)).toEqual({ bash: "ask" });
		expect(device.lastSeenAt).toBeInstanceOf(Date);
		expect(device.machine?.capabilities.files).toBe(true);
	});

	it("calls a computer the gateway removed revoked", async () => {
		stubFetch(
			answers({ items: [agentComputer("a", { enrollAgain: "revoked" })], nextCursor: null })
		);
		const [device] = (await listDevices()).devices;
		expect([device.status, device.reenroll]).toEqual(["revoked", "revoked"]);
	});

	const connectorsComputer = (id: string, more: Record<string, unknown> = {}) => ({
		...agentComputer(id),
		agents: { used: false },
		connectors: { offered: true },
		...more,
	});

	it("lists the computers used only for connectors: offered, not a browser, pending or revoked", async () => {
		stubFetch(
			answers({
				items: [
					agentComputer("agents"),
					connectorsComputer("offered"),
					connectorsComputer("browser", { kind: "browser" }),
					connectorsComputer("pending", { pending: true }),
					connectorsComputer("revoked", { enrollAgain: "revoked" }),
					connectorsComputer("not-offered", { connectors: { offered: false } }),
				],
				nextCursor: null,
			})
		);
		const { devices, connectorsOnly } = await listDevices();
		expect(devices.map((d) => d.id)).toEqual(["agents"]);
		expect(connectorsOnly.map((d) => d.id)).toEqual(["offered"]);
	});

	it("forgets a removed computer used only for connectors, and all of them on a stale sign-in", async () => {
		stubFetch(
			answers({
				items: [connectorsComputer("c1"), connectorsComputer("c2")],
				nextCursor: null,
			})
		);
		await refreshCodeDevices();
		expect(codeDeviceList.connectorsOnly.map((d) => d.id)).toEqual(["c1", "c2"]);
		dropCodeDevice("c1");
		expect(codeDeviceList.connectorsOnly.map((d) => d.id)).toEqual(["c2"]);
		flagCodeReauth();
		expect(codeDeviceList.connectorsOnly).toEqual([]);
	});

	it("hides the panel when the sign-in is too old", async () => {
		stubFetch(problem(401, "reauth_required", "Sign in again."));
		await expect(listDevices()).rejects.toMatchObject({ status: 401 });
		expect(codeReauth.required).toBe(true);
	});
});
