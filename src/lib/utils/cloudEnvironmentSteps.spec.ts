import { describe, expect, it } from "vitest";
import { cloudStep, formatMb } from "./cloudEnvironmentSteps";

const machine = (state: "running" | "stopped") => ({
	state,
	diskMb: null,
	limits: { memoryMb: null, cpus: null, diskMb: null },
	idleStopMinutes: null,
	restartImage: { galopinVersion: null, differsFromRunning: null },
});

describe("cloudStep: where an environment is on the way to ready", () => {
	it("is creating until the manager has a running container", () => {
		expect(cloudStep({ state: "starting", machine: null, deviceId: null })).toBe("creating");
		expect(cloudStep({ state: "starting", machine: machine("stopped"), deviceId: null })).toBe(
			"creating"
		);
	});
	it("is starting once the container runs and galopin has not connected", () => {
		expect(cloudStep({ state: "starting", machine: machine("running"), deviceId: null })).toBe(
			"starting"
		);
	});
	it("is pairing once a machine row exists and the server is not done", () => {
		expect(cloudStep({ state: "starting", machine: machine("running"), deviceId: "d1" })).toBe(
			"pairing"
		);
	});
	it("is ready when the server says ready", () => {
		expect(cloudStep({ state: "ready", machine: machine("running"), deviceId: "d1" })).toBe(
			"ready"
		);
	});
});

describe("formatMb", () => {
	it("writes sizes as the panel does", () => {
		expect(formatMb(120)).toBe("120 MB");
		expect(formatMb(1200)).toBe("1.2 GB");
		expect(formatMb(10240)).toBe("10 GB");
		expect(formatMb(511.6)).toBe("512 MB");
	});
});
