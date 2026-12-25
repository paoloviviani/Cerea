import base from "./playwright.config.ts";
export default {
	...base,
	testMatch: /mock\.spec\.ts/,
	outputDir: "../../test-results/mock",
	webServer: (base.webServer as { command: string }[]).filter(
		(s) => !s.command.includes("mock-renderer")
	),
	projects: [
		{
			name: "chromium",
			use: {
				browserName: "chromium",
				launchOptions: { executablePath: "/opt/pw-browsers/chromium" },
			},
		},
	],
};
