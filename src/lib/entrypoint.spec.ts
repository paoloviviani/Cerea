/**
 * The chat image's entrypoint (`entrypoint.sh`): the signal that stops the container has to reach
 * the server. The real script runs, with a stand-in for `dotenv`, which starts the server.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const entrypoint = fileURLToPath(new URL("../../entrypoint.sh", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "entrypoint-"));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("passes the stop signal on to the server", async () => {
	const stub = join(dir, "dotenv");
	writeFileSync(
		stub,
		[
			`#!${process.execPath}`,
			`process.on("SIGTERM", () => { console.log("stopped"); process.exit(0); });`,
			// Ends by itself, so that a failing run leaves nothing behind.
			`setTimeout(() => process.exit(3), 5_000);`,
			`console.log("started");`,
		].join("\n")
	);
	chmodSync(stub, 0o755);
	const child = spawn("/bin/bash", [entrypoint], {
		env: { PATH: `${dir}:${process.env.PATH}`, INCLUDE_DB: "false" },
		stdio: ["ignore", "pipe", "inherit"],
	});
	let out = "";
	child.stdout.on("data", (chunk) => {
		out += chunk;
		if (String(chunk).includes("started")) child.kill("SIGTERM");
	});
	await once(child, "close");
	expect(out).toContain("stopped");
	expect(child.exitCode).toBe(0);
}, 15_000);
