/** The `agent-use` action of PATCH /api/v2/code/devices: gate, body and status mapping. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

const gate = vi.hoisted(() => ({ allowed: true }));
const set = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/codeDevices.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/codeDevices.ts")>()),
	requireCodeAgents: vi.fn(async () => {
		if (!gate.allowed) error(404, "Coding agents are not available for your account.");
	}),
}));
vi.mock("#lib/server/code/agentUse.ts", () => ({ setAgentUse: set }));

import { PATCH } from "./+server";

const owner = new ObjectId();
const patch = (body: unknown, id = "abc") =>
	PATCH({
		locals: { user: { _id: owner }, sessionId: "s" },
		url: new URL(`http://localhost/api/v2/code/devices?id=${id}`),
		request: new Request("http://localhost/x", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	} as never);

beforeEach(() => {
	gate.allowed = true;
	set.mockReset().mockResolvedValue({ ok: true });
});

describe("agent-use", () => {
	it("switches for the signed-in user, both ways", async () => {
		for (const value of [false, true]) {
			expect((await patch({ action: "agent-use", value })).status).toBe(200);
			expect(set).toHaveBeenLastCalledWith(owner, "abc", value, expect.objectContaining({}));
		}
	});

	it("needs a boolean, and the coding-agent gate", async () => {
		await expect(patch({ action: "agent-use", value: "no" })).rejects.toMatchObject({
			status: 400,
		});
		gate.allowed = false;
		await expect(patch({ action: "agent-use", value: true })).rejects.toMatchObject({
			status: 404,
		});
		expect(set).not.toHaveBeenCalled();
	});

	it.each([
		["not_found", 404],
		["not_paired", 409],
		["cloud_environment", 409],
		["browser", 409],
		["connectors_only", 409],
		["local_connectors_unavailable", 409],
		["not_switched_off", 409],
	])("answers %s with %i", async (reason, status) => {
		set.mockResolvedValue({ ok: false, reason });
		await expect(patch({ action: "agent-use", value: false })).rejects.toMatchObject({ status });
	});
});
