import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET } from "./+server.ts";
import { setChatReplicasForTests } from "#lib/server/code/relay/facts.ts";
import { Bus, setBusForTests } from "#lib/server/bus/index.ts";
import { FakeTransport } from "#lib/server/bus/fakeTransport.ts";

describe("healthcheck (readiness)", () => {
	afterEach(() => {
		setChatReplicasForTests(undefined);
		setBusForTests(undefined);
	});

	it("is OK with one replica, with Valkey unset or down", async () => {
		setChatReplicasForTests(1);
		setBusForTests(new Bus(null));
		expect((await GET()).status).toBe(200);
		const t = new FakeTransport();
		setBusForTests(new Bus(t));
		expect((await GET()).status).toBe(200);
	});

	it("fails with several replicas when Valkey is unset or down, and passes when it is up", async () => {
		setChatReplicasForTests(2);
		setBusForTests(new Bus(null));
		expect((await GET()).status).toBe(503);
		const t = new FakeTransport();
		setBusForTests(new Bus(t));
		expect((await GET()).status).toBe(503);
		t.setUp(true);
		expect((await GET()).status).toBe(200);
		t.setUp(false);
		expect((await GET()).status).toBe(503);
	});
});
