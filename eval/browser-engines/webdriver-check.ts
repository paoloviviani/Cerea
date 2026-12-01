/* eslint-disable */
/** navigator.webdriver as each candidate's browser reports it (no flags of ours beyond --no-sandbox/headless); no model. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startEval } from "./fixtures.ts";
const here = import.meta.dirname,
	CH = "/home/ubuntu/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome";
const fx = await startEval();
const cfg: Record<string, [string[], Record<string, string>]> = {
	pw: [
		[
			`${here}/node_modules/@playwright/mcp/cli.js`,
			"--headless",
			"--isolated",
			"--browser",
			"chromium",
			"--executable-path",
			CH,
			"--no-sandbox",
		],
		{},
	],
	cdt: [
		[
			`${here}/node_modules/chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js`,
			"--headless",
			"--isolated",
			"--no-usage-statistics",
			"-e",
			CH,
			"--chrome-arg=--no-sandbox",
		],
		{ CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1" },
	],
};
for (const [k, [args, env]] of Object.entries(cfg)) {
	const c = new Client({ name: "wd", version: "1" });
	await c.connect(
		new StdioClientTransport({
			command: "node",
			args,
			env: { ...(process.env as Record<string, string>), ...env },
			stderr: "ignore",
		})
	);
	const nav =
		k === "pw"
			? { name: "browser_navigate", arguments: { url: `${fx.base}/ext-page` } }
			: { name: "new_page", arguments: { url: `${fx.base}/ext-page` } };
	await c.callTool(nav);
	const ev =
		k === "pw"
			? { name: "browser_evaluate", arguments: { function: "() => navigator.webdriver" } }
			: {
					name: "evaluate_script",
					arguments: { pageId: 1, function: "() => navigator.webdriver" },
				};
	const r: any = await c.callTool(ev);
	console.log(k, JSON.stringify(r.content?.[0]?.text).slice(0, 160));
	await c.close();
}
await fx.close();
process.exit(0);
