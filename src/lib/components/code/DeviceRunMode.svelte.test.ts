import { describe, it, expect, afterEach } from "vitest";
import { page } from "vitest/browser";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import DeviceRunMode from "./DeviceRunMode.svelte";
import DeviceRunModeDialog from "./DeviceRunModeDialog.svelte";
import { displayRunMode, knownRunMode } from "#lib/galopinRunMode.ts";
import type { CodeDeviceView } from "#lib/server/codeDevices.ts";

afterEach(async () => await unmountRendered());

function device(over: Partial<CodeDeviceView> = {}): CodeDeviceView {
	return {
		id: "d1",
		name: "box",
		status: "paired",
		backends: [],
		policy: {},
		credentialState: "ok",
		online: true,
		createdAt: new Date(),
		...over,
	} as CodeDeviceView;
}

describe("DeviceRunMode", () => {
	it.each([
		["service", "service", "Runs as a service"],
		["system_service", "service", "Runs as a system service"],
		["terminal", "terminal", "Runs in a terminal"],
		["mac_app", "retired app", "Runs under the retired Cerea connector"],
		["docker", "container", "Runs in a container"],
	])(
		"shows %s as a short label whose accessible name says what it means",
		async (mode, short, full) => {
			await renderWithApp(DeviceRunMode, { device: device({ agentRunMode: mode }) });
			const el = page.getByTestId("device-run-mode");
			await expect.element(el).toMatchTextContent(short);
			expect(el.element().textContent).toContain(full); // sr-only full text
			expect(el.element().getAttribute("title")).toBe(full);
			expect(el.element().querySelector("details")).toBeNull();
			expect(el.element().getAttribute("data-mode")).toBe(mode);
		}
	);

	it.each([
		["service", "galopin service uninstall"],
		["system_service", "sudo systemctl stop galopin"],
		["terminal", "galopin service install"],
		["mac_app", "Install the Cerea desktop app"],
		["docker", "docker stop"],
	])("the %s guidance is in the dialog opened from the menu", async (mode, hint) => {
		await renderWithApp(DeviceRunModeDialog, {
			device: device({ agentRunMode: mode }),
			onclose: () => {},
		});
		const help = page.getByTestId("device-run-mode-help");
		expect(help.element().textContent).toContain(hint);
	});

	const upgrade = { inPlace: false, reason: "desktop_app" };

	it("calls a galopin the desktop app runs Desktop app, not terminal", async () => {
		const app = device({ agentRunMode: "terminal", agentUpgrade: upgrade });
		await renderWithApp(DeviceRunMode, { device: app });
		const el = page.getByTestId("device-run-mode").element();
		expect(el.getAttribute("data-mode")).toBe("desktop_app");
		expect(el.querySelector("[aria-hidden]")?.textContent).toBe("Desktop app");
		expect(el.getAttribute("title")).toBe("Runs in the Cerea desktop app");
		expect(el.className).not.toContain("warn");
		await unmountRendered();
		await renderWithApp(DeviceRunModeDialog, { device: app, onclose: () => {} });
		const help = page.getByTestId("device-run-mode-help").element().textContent;
		expect(help).toContain("quit the app or press Stop");
		expect(help).not.toContain("terminal");
	});

	it("derives desktop_app only from a terminal run of the app's galopin", () => {
		expect(displayRunMode({ agentRunMode: "service", agentUpgrade: upgrade })).toBe("service");
		expect(displayRunMode({ agentRunMode: "terminal" })).toBe("terminal");
		expect(displayRunMode({ agentUpgrade: upgrade })).toBeNull();
		expect(displayRunMode({ agentRunMode: "desktop_app", agentUpgrade: upgrade })).toBeNull();
	});

	it("shows nothing for an older galopin or a word it does not know", async () => {
		await renderWithApp(DeviceRunMode, { device: device() });
		expect(document.querySelector("[data-testid=device-run-mode]")).toBeNull();
		await unmountRendered();
		await renderWithApp(DeviceRunMode, { device: device({ agentRunMode: "kubernetes" }) });
		expect(document.querySelector("[data-testid=device-run-mode]")).toBeNull();
	});

	it("knows exactly the five words galopin reports", () => {
		expect(
			["service", "terminal", "mac_app", "docker", "x", null, undefined].map(knownRunMode)
		).toEqual(["service", "terminal", "mac_app", "docker", null, null, null]);
	});
});
