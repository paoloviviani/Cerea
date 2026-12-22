// Chromium with the unpacked extension, and the pinned Playwright MCP in its extension mode.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const here = path.dirname(fileURLToPath(import.meta.url));
export const extensionDir = path.resolve(here, "../..");
const pinned = path.resolve(extensionDir, "../agent/internal/pwmcp");

/** The Playwright MCP that galopin and Cerea pin, installed from its own lockfile. */
export function installPlaywrightMcp() {
	const dir = process.env.PWMCP_DIR || path.join(here, "..", ".pwmcp");
	const cli = path.join(dir, "node_modules/@playwright/mcp/cli.js");
	const want = JSON.parse(fs.readFileSync(path.join(pinned, "package.json"), "utf8")).dependencies[
		"@playwright/mcp"
	];
	const have = () => {
		try {
			return JSON.parse(
				fs.readFileSync(path.join(dir, "node_modules/@playwright/mcp/package.json"), "utf8")
			).version;
		} catch {
			return "";
		}
	};
	if (have() !== want) {
		fs.mkdirSync(dir, { recursive: true });
		for (const file of ["package.json", "package-lock.json"]) {
			fs.copyFileSync(path.join(pinned, file), path.join(dir, file));
		}
		execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir, stdio: "inherit" });
	}
	return cli;
}

/**
 * A copy of the extension as it ships, except that the hosts of the test are granted up front:
 * Chrome's permission prompt cannot be answered by a test.
 *
 * @param {{viewport?: {width: number, height: number} | null, args?: string[]}} [options] for the
 * docs screenshots: `viewport: null` with a `--window-size` in `args` gives a panel of that size
 */
export async function launchBrowser({ viewport = { width: 360, height: 640 }, args = [] } = {}) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cerea-ext-"));
	const copy = path.join(tmp, "extension");
	fs.cpSync(extensionDir, copy, {
		recursive: true,
		filter: (source) => !path.relative(extensionDir, source).startsWith("test"),
	});
	const manifest = JSON.parse(fs.readFileSync(path.join(copy, "manifest.json"), "utf8"));
	manifest.host_permissions = ["http://localhost/*", "http://127.0.0.1/*"];
	fs.writeFileSync(path.join(copy, "manifest.json"), JSON.stringify(manifest));
	const executablePath =
		process.env.CHROMIUM_PATH ||
		(fs.existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);
	const context = await chromium.launchPersistentContext(path.join(tmp, "profile"), {
		executablePath,
		channel: executablePath ? undefined : "chromium",
		headless: false,
		viewport,
		// Explicit even when unset: inside a Playwright test, `use` would fill it in.
		deviceScaleFactor: viewport ? 2 : undefined,
		args: [
			...(process.env.HEADED ? [] : ["--headless=new"]),
			`--disable-extensions-except=${copy}`,
			`--load-extension=${copy}`,
			"--host-resolver-rules=MAP a.test 127.0.0.1, MAP b.test 127.0.0.1",
			"--no-sandbox",
			...args,
		],
		ignoreDefaultArgs: ["--disable-extensions"],
	});
	// Playwright, which drives this test, would otherwise dismiss the dialogs itself.
	const keepDialogs = (/** @type {import("playwright").Page} */ page) =>
		page.on("dialog", () => {});
	context.pages().forEach(keepDialogs);
	context.on("page", keepDialogs);
	return { context, tmp };
}

/** @param {string} cli @param {string} announce host:port of the fake Cerea */
export async function startMcp(cli, announce) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "cerea-ext-mcp-"));
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [
			cli,
			"--extension",
			"--executable-path",
			path.join(here, "launcher.mjs"),
			"--no-webmcp",
			"--output-dir",
			path.join(home, "out"),
		],
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			CEREA_ANNOUNCE: announce,
			PLAYWRIGHT_MCP_EXTENSION_TOKEN: "unused-by-cerea",
		},
		cwd: home,
		stderr: "pipe",
	});
	let stderr = "";
	const client = new Client({ name: "cerea-extension-test", version: "0.0.0" });
	transport.stderr?.on("data", (d) => (stderr += d));
	await client.connect(transport);
	const call = async (/** @type {string} */ name, args = {}) => {
		const began = Date.now();
		if (process.env.TRACE_CALLS) process.stderr.write(`call ${name} ${JSON.stringify(args)}\n`);
		const result = await client.callTool({ name, arguments: args }, { timeout: 30_000 });
		if (process.env.TRACE_CALLS) process.stderr.write(`  ${Date.now() - began} ms\n`);
		const output = (result.content || [])
			.filter((c) => c.type === "text")
			.map((c) => c.text)
			.join("\n");
		return { output, isError: !!result.isError, content: result.content || [] };
	};
	return { client, call, close: () => client.close(), stderr: () => stderr };
}
