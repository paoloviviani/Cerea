/** The administrator's switch for cloud environments (ADR 0130): admin only, can turn off, never turns on beyond the operator's switch. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, setMock } = vi.hoisted(() => ({
	state: { admin: true, manager: "true", store: {} as Record<string, string>, deployed: true },
	setMock: vi.fn(),
}));

vi.mock("$lib/server/admin", () => ({
	requireAdmin: vi.fn(async () => {
		if (!state.admin) throw Object.assign(new Error("forbidden"), { status: 403 });
		return { email: "admin@example.org", isAdmin: true };
	}),
}));
vi.mock("$lib/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("$lib/server/config", () => ({
	config: new Proxy(
		{
			set: async (k: string, v: string) => {
				setMock(k, v);
				state.store[k] = v;
			},
			getSaved: (k: string) => state.store[k],
		} as Record<string, unknown>,
		{
			get: (t, k: string) =>
				k === "ENABLE_CONFIG_MANAGER" ? state.manager : k in t ? t[k] : state.store[k],
		}
	),
}));
vi.mock("$lib/server/code/cloud/settings", () => ({
	machinesDeployed: () => state.deployed,
	adminAllowsCloudEnvironments: () => state.store.CLOUD_ENVIRONMENTS_ENABLED !== "false",
	cloudEnvironmentsOffReason: () =>
		!state.deployed
			? "not_deployed"
			: state.store.CLOUD_ENVIRONMENTS_ENABLED === "false"
				? "admin_off"
				: null,
}));

import { GET, PUT } from "./+server";

const get = () => ({ locals: {} }) as unknown as Parameters<typeof GET>[0];
const put = (body: unknown) =>
	({
		locals: {},
		request: new Request("http://localhost/api/v2/admin/cloud-environments", {
			method: "PUT",
			body: JSON.stringify(body),
		}),
	}) as unknown as Parameters<typeof PUT>[0];

beforeEach(() => {
	state.admin = true;
	state.manager = "true";
	state.store = {};
	state.deployed = true;
	setMock.mockClear();
});

describe("admin: cloud environments", () => {
	it("is for administrators only", async () => {
		state.admin = false;
		await expect(GET(get())).rejects.toMatchObject({ status: 403 });
		await expect(PUT(put({ enabled: false }))).rejects.toMatchObject({ status: 403 });
		expect(setMock).not.toHaveBeenCalled();
	});
	it("turns it off for the deployment, and back on", async () => {
		expect(await (await GET(get())).json()).toMatchObject({
			deployed: true,
			enabled: true,
			reason: null,
		});
		const off = await (await PUT(put({ enabled: false }))).json();
		expect(off).toMatchObject({ enabled: false, reason: "admin_off" });
		expect(setMock).toHaveBeenCalledWith("CLOUD_ENVIRONMENTS_ENABLED", "false");
		const on = await (await PUT(put({ enabled: true }))).json();
		expect(on).toMatchObject({ enabled: true, reason: null });
	});
	it("cannot turn on what the operator did not deploy", async () => {
		state.deployed = false;
		const r = await (await PUT(put({ enabled: true }))).json();
		expect(r).toMatchObject({ deployed: false, reason: "not_deployed" });
	});
	it("refuses a bad body and a deployment that keeps its config in the environment", async () => {
		await expect(PUT(put({ enabled: "yes" }))).rejects.toMatchObject({ status: 400 });
		state.manager = "false";
		await expect(PUT(put({ enabled: false }))).rejects.toMatchObject({ status: 409 });
	});
});
