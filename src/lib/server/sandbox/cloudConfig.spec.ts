import { describe, expect, it } from "vitest";
import { parseSandboxSettings } from "./config";
import { parseCloudSettings } from "./cloudConfig";

const noSandbox = parseSandboxSettings({});
const sandboxLocal = parseSandboxSettings({
	SANDBOX: "local",
	SANDBOX_MANAGER_URL: "http://sandbox-manager:8080",
	SANDBOX_MANAGER_TOKEN: "sbx-token",
});

describe("cloud environments manager settings", () => {
	it("are off by default and say nothing", () => {
		expect(parseCloudSettings({}, noSandbox)).toEqual({ config: null, mode: "off", problems: [] });
		expect(parseCloudSettings({ CLOUD_ENVIRONMENTS: "off" }, noSandbox).problems).toEqual([]);
	});

	it("are on with their own address and token, whatever SANDBOX is", () => {
		const s = parseCloudSettings(
			{
				CLOUD_ENVIRONMENTS: "remote",
				CLOUD_MANAGER_URL: "https://cloud.example.org/",
				CLOUD_MANAGER_TOKEN: "cloud-token",
			},
			sandboxLocal
		);
		expect(s.config).toEqual({
			mode: "remote",
			url: "https://cloud.example.org",
			token: "cloud-token",
			legacy: false,
		});
		// never the sandbox's manager
		expect(s.config?.url).not.toBe("http://sandbox-manager:8080");
		// and works with code execution off
		expect(
			parseCloudSettings(
				{
					CLOUD_ENVIRONMENTS: "local",
					CLOUD_MANAGER_URL: "http://sandbox-manager:8080",
					CLOUD_MANAGER_TOKEN: "t",
				},
				noSandbox
			).config?.mode
		).toBe("local");
	});

	it("treats a half-set or mixed config as off, with a reason", () => {
		const noToken = parseCloudSettings(
			{ CLOUD_ENVIRONMENTS: "remote", CLOUD_MANAGER_URL: "https://c.example.org" },
			noSandbox
		);
		expect(noToken.config).toBeNull();
		expect(noToken.problems.join()).toContain("CLOUD_MANAGER_TOKEN");
		const noUrl = parseCloudSettings(
			{ CLOUD_ENVIRONMENTS: "local", CLOUD_MANAGER_TOKEN: "t" },
			noSandbox
		);
		expect(noUrl.config).toBeNull();
		expect(noUrl.problems.join()).toContain("CLOUD_MANAGER_URL");
		const offWithUrl = parseCloudSettings(
			{ CLOUD_ENVIRONMENTS: "off", CLOUD_MANAGER_URL: "http://x:1" },
			noSandbox
		);
		expect(offWithUrl.config).toBeNull();
		expect(offWithUrl.problems.length).toBe(1);
		expect(
			parseCloudSettings({ CLOUD_ENVIRONMENTS: "sideways" }, noSandbox).problems.join()
		).toContain("not off, local or remote");
		expect(
			parseCloudSettings({ CLOUD_MANAGER_URL: "http://x:1", CLOUD_MANAGER_TOKEN: "t" }, noSandbox)
				.config
		).toBeNull();
	});

	it("keeps an old SANDBOX=local + SANDBOX_MACHINES_ENABLED=true install working, with a deprecation note", () => {
		const s = parseCloudSettings({ SANDBOX_MACHINES_ENABLED: "true" }, sandboxLocal);
		expect(s.config).toEqual({
			mode: "local",
			url: "http://sandbox-manager:8080",
			token: "sbx-token",
			legacy: true,
		});
		expect(s.problems.join()).toContain("deprecated");
	});

	it("the old switch alone, without a working SANDBOX manager, stays off", () => {
		const s = parseCloudSettings({ SANDBOX_MACHINES_ENABLED: "true" }, noSandbox);
		expect(s.config).toBeNull();
		expect(s.problems.length).toBe(1);
	});

	it("an explicit CLOUD_ENVIRONMENTS wins over the old switch", () => {
		expect(
			parseCloudSettings(
				{ CLOUD_ENVIRONMENTS: "off", SANDBOX_MACHINES_ENABLED: "true" },
				sandboxLocal
			).config
		).toBeNull();
	});

	it("SANDBOX_MACHINES_ENABLED=false or unset never turns it on", () => {
		expect(
			parseCloudSettings({ SANDBOX_MACHINES_ENABLED: "false" }, sandboxLocal).config
		).toBeNull();
		expect(parseCloudSettings({}, sandboxLocal).config).toBeNull();
	});
});
