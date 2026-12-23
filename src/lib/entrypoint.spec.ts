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
import { afterAll, expect, it } from "vitest";

const entrypoint = fileURLToPath(new URL("../../entrypoint.sh", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "entrypoint-"));
const stub = join(dir, "dotenv");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("passes the stop signal on to the server, and waits for it", async () => {
	writeFileSync(
		stub,
		[
			`#!${process.execPath}`,
			`process.on("SIGTERM", () => { setTimeout(() => { console.log("stopped"); process.exit(0); }, 300); });`,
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

it.each([
	["exit 7", 7],
	["kill -KILL $$", 137],
])(
	"ends with the server's exit code: %s",
	async (end, code) => {
		writeFileSync(stub, `#!/bin/bash\nsleep 0.2\n${end}\n`);
		chmodSync(stub, 0o755);
		const child = spawn("/bin/bash", [entrypoint], {
			env: { PATH: `${dir}:${process.env.PATH}`, INCLUDE_DB: "false" },
			stdio: "ignore",
		});
		await once(child, "close");
		expect(child.exitCode).toBe(code);
	},
	15_000
);
