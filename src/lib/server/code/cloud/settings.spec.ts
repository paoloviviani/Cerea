/** The switches and addresses of cloud environments (ADR 0130): the operator's env, the administrator's saved off, and no way to repoint a container from the admin screen. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	saved: {} as Record<string, string | undefined>,
	cfg: {} as Record<string, string | undefined>,
	manager: true,
}));

vi.mock("$env/dynamic/private", () => ({
	env: new Proxy({}, { get: (_t, p: string) => state.env[p] }),
}));
vi.mock("$app/paths", () => ({ base: "/chat" }));
vi.mock("$lib/server/sandbox/boot", () => ({
	sandboxSettings: () => ({
		config: state.manager ? { mode: "local", url: "http://m", token: "t" } : null,
		mode: "local",
		problems: [],
	}),
}));
vi.mock("$lib/server/config", () => ({
	config: new Proxy({ getSaved: (k: string) => state.saved[k] } as Record<string, unknown>, {
		get: (t, p: string) => (p in t ? t[p] : state.cfg[p]),
	}),
}));

import {
	adminAllowsCloudEnvironments,
	cloudCereaUrl,
	cloudEnvironmentsEnabled,
	cloudEnvironmentsOffReason,
	cloudEnvironmentsPerUser,
	cloudGatewayUrl,
	machinesDeployed,
} from "./settings";

beforeEach(() => {
	state.env = {};
	state.saved = {};
	state.cfg = {};
	state.manager = true;
});

describe("cloud environments: the switches", () => {
	it("are off by default", () => {
		expect(cloudEnvironmentsEnabled()).toBe(false);
		expect(cloudEnvironmentsOffReason()).toBe("not_deployed");
	});
	it("need exactly SANDBOX_MACHINES_ENABLED=true and a manager", () => {
		for (const v of ["", "1", "yes", "on", "false"]) {
			state.env.SANDBOX_MACHINES_ENABLED = v;
			expect(machinesDeployed()).toBe(false);
		}
		state.env.SANDBOX_MACHINES_ENABLED = "true";
		expect(machinesDeployed()).toBe(true);
		state.manager = false;
		expect(machinesDeployed()).toBe(false);
	});
	it("the administrator's saved false turns it off; nothing the administrator saves turns it on", () => {
		state.env.SANDBOX_MACHINES_ENABLED = "true";
		expect(cloudEnvironmentsEnabled()).toBe(true);
		state.saved.CLOUD_ENVIRONMENTS_ENABLED = "false";
		expect(adminAllowsCloudEnvironments()).toBe(false);
		expect(cloudEnvironmentsOffReason()).toBe("admin_off");
		state.env.SANDBOX_MACHINES_ENABLED = "";
		state.saved.CLOUD_ENVIRONMENTS_ENABLED = "true";
		expect(cloudEnvironmentsEnabled()).toBe(false);
	});
});

describe("cloud environments: the addresses a container is told", () => {
	it("come from the operator's environment, never from the admin's saved settings", () => {
		state.cfg.PUBLIC_ORIGIN = "https://public.example.org/";
		expect(cloudCereaUrl()).toBe("https://public.example.org/chat");
		state.env.CLOUD_ENV_CEREA_URL = "https://internal.example.org";
		expect(cloudCereaUrl()).toBe("https://internal.example.org/chat");
		state.saved.CLOUD_ENV_CEREA_URL = "https://evil.example.org";
		expect(cloudCereaUrl()).toBe("https://internal.example.org/chat");
	});
	it("names the gateway's /v1 base", () => {
		expect(cloudGatewayUrl()).toBe("");
		state.cfg.OPENAI_BASE_URL = "https://gw.example.org/v1";
		expect(cloudGatewayUrl()).toBe("https://gw.example.org/v1");
		state.cfg.CODE_GATEWAY_ORIGIN = "https://llm.example.org";
		expect(cloudGatewayUrl()).toBe("https://llm.example.org/v1");
		state.env.CLOUD_ENV_GATEWAY_URL = "https://gw2.example.org/v1/";
		expect(cloudGatewayUrl()).toBe("https://gw2.example.org/v1");
	});
});

describe("cloud environments: the per-user limit", () => {
	it("is 3 unless the operator sets a whole number from 1", () => {
		expect(cloudEnvironmentsPerUser()).toBe(3);
		for (const v of ["", " ", "0", "-1", "2.5", "many", "NaN"]) {
			state.env = { SANDBOX_MACHINES_PER_USER: v };
			expect(cloudEnvironmentsPerUser()).toBe(3);
		}
		for (const [v, n] of [
			["1", 1],
			[" 5 ", 5],
			["20", 20],
		] as const) {
			state.env = { SANDBOX_MACHINES_PER_USER: v };
			expect(cloudEnvironmentsPerUser()).toBe(n);
		}
	});
	it("is the operator's alone: a saved administrator setting cannot change it", () => {
		state.saved = { SANDBOX_MACHINES_PER_USER: "9" };
		state.cfg = { SANDBOX_MACHINES_PER_USER: "9" };
		expect(cloudEnvironmentsPerUser()).toBe(3);
	});
});
