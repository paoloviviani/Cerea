import { describe, expect, it } from "vitest";
import { trayLabels, TRAY_OPEN, TRAY_QUIT } from "../src/main/trayMenu.ts";

describe("the tray menu's words", () => {
	it("says no server yet, with no profile", () => {
		expect(trayLabels({ running: false, paired: false })).toEqual({
			tooltip: "Cerea",
			status: "No server yet",
		});
	});

	it("says connected to the server when galopin runs and is paired", () => {
		expect(
			trayLabels({ profile: "Work", server: "Cerea Main", running: true, paired: true })
		).toEqual({ tooltip: "Cerea: Work", status: "Connected to Cerea Main" });
	});

	it("names the profile when the server has no name", () => {
		expect(trayLabels({ profile: "Home", server: "", running: true, paired: true }).status).toBe(
			"Connected to Home"
		);
	});

	it("says galopin is not running when it does not run, paired or not", () => {
		expect(
			trayLabels({ profile: "Work", server: "Cerea Main", running: false, paired: true }).status
		).toBe("galopin is not running");
		expect(trayLabels({ profile: "Work", running: false, paired: false }).status).toBe(
			"galopin is not running"
		);
	});

	it("warns that another galopin runs, with its PID, ahead of the rest", () => {
		expect(
			trayLabels({
				profile: "Work",
				server: "Cerea Main",
				running: false,
				paired: true,
				other: 4242,
			}).status
		).toBe("Another galopin is running (PID 4242, started from a terminal or a service)");
	});

	it("uses the same item names as the Connector's menu", () => {
		expect(TRAY_OPEN).toBe("Open Cerea");
		expect(TRAY_QUIT).toBe("Quit Cerea");
	});
});
