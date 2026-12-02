import { describe, expect, it } from "vitest";
import { parseCloudSettings } from "./cloudConfig";

describe("cloud environments manager settings", () => {
	it("are off by default and say nothing", () => {
		expect(parseCloudSettings({})).toEqual({ config: null, mode: "off", problems: [] });
		expect(parseCloudSettings({ CLOUD_ENVIRONMENTS: "off" }).problems).toEqual([]);
	});

	it("are on with their own address and token", () => {
		const s = parseCloudSettings({
			CLOUD_ENVIRONMENTS: "remote",
			CLOUD_MANAGER_URL: "https://cloud.example.org/",
			CLOUD_MANAGER_TOKEN: "cloud-token",
		});
		expect(s.config).toEqual({
			mode: "remote",
			url: "https://cloud.example.org",
			token: "cloud-token",
			tlsInsecure: false,
		});
		expect(
			parseCloudSettings({
				CLOUD_ENVIRONMENTS: "local",
				CLOUD_MANAGER_URL: "http://sandbox-manager:8080",
				CLOUD_MANAGER_TOKEN: "t",
			}).config?.mode
		).toBe("local");
	});

	it("treats a half-set or mixed config as off, with a reason", () => {
		const noToken = parseCloudSettings({
			CLOUD_ENVIRONMENTS: "remote",
			CLOUD_MANAGER_URL: "https://c.example.org",
		});
		expect(noToken.config).toBeNull();
		expect(noToken.problems.join()).toContain("CLOUD_MANAGER_TOKEN");
		const noUrl = parseCloudSettings({ CLOUD_ENVIRONMENTS: "local", CLOUD_MANAGER_TOKEN: "t" });
		expect(noUrl.config).toBeNull();
		expect(noUrl.problems.join()).toContain("CLOUD_MANAGER_URL");
		const offWithUrl = parseCloudSettings({
			CLOUD_ENVIRONMENTS: "off",
			CLOUD_MANAGER_URL: "http://x:1",
		});
		expect(offWithUrl.config).toBeNull();
		expect(offWithUrl.problems.length).toBe(1);
		expect(parseCloudSettings({ CLOUD_ENVIRONMENTS: "sideways" }).problems.join()).toContain(
			"not off, local or remote"
		);
		expect(
			parseCloudSettings({ CLOUD_MANAGER_URL: "http://x:1", CLOUD_MANAGER_TOKEN: "t" }).config
		).toBeNull();
	});

	it("ignores the retired SANDBOX_MACHINES_ENABLED, with one warning naming the command", () => {
		const s = parseCloudSettings({ SANDBOX_MACHINES_ENABLED: "true" });
		expect(s.config).toBeNull();
		expect(s.problems).toHaveLength(1);
		expect(s.problems[0]).toContain("no longer read");
		expect(s.problems[0]).toContain("./configure --cloud-environments local");
	});

	it("never lets the retired switch turn on or override anything", () => {
		expect(
			parseCloudSettings({ CLOUD_ENVIRONMENTS: "off", SANDBOX_MACHINES_ENABLED: "true" }).config
		).toBeNull();
		expect(parseCloudSettings({ SANDBOX_MACHINES_ENABLED: "false" })).toEqual({
			config: null,
			mode: "off",
			problems: [],
		});
		const on = parseCloudSettings({
			CLOUD_ENVIRONMENTS: "local",
			CLOUD_MANAGER_URL: "http://m:8080",
			CLOUD_MANAGER_TOKEN: "t",
			SANDBOX_MACHINES_ENABLED: "true",
		});
		expect(on.config?.mode).toBe("local");
		expect(on.problems).toEqual([]);
	});
});
