// A stand-in galopin for the smoke and the screens: it answers the `files` commands (ADR 0138) from a
// JSON file, so the folder list works before the real commands exist, and runs the real galopin for
// everything else. Not shipped; a dev tool.
import { chmodSync, writeFileSync } from "node:fs";

/** Writes an executable at `file`. `store` is the JSON file holding `[{path, write}]`. */
export function writeFakeGalopin(file, realGalopin, store) {
	writeFileSync(
		file,
		`#!${process.execPath}
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
const [cmd, sub, ...rest] = process.argv.slice(2);
if (cmd === "run") {
	// stays up, as a connected galopin run does
	process.on("SIGTERM", () => process.exit(0));
	console.log("link: connected (stand-in)");
	setInterval(() => {}, 1000);
} else if (cmd === "enroll" && process.env.GALOPIN_NO_BROWSER === "1") {
	// The desktop app's pairing at first sign-in: the loopback sign-in without a system browser. Prints the
	// address of the sign-in page (on the identity provider FAKE_IDP) and finishes when it is sent back here.
	const argv = process.argv.slice(2);
	const at = (f) => argv[argv.indexOf(f) + 1];
	const file = argv.includes("--creds")
		? at("--creds")
		: join(process.env.XDG_CONFIG_HOME, "galopin", "credentials.json");
	const srv = http.createServer((req, res) => {
		res.end("You can close this window.");
		if (!req.url.startsWith("/callback")) return;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({
				cerea_origin: at("--cerea"),
				issuer: process.env.FAKE_IDP,
				client_id: "opencode-enrollment",
				...(argv.includes("--connectors-only") ? { mode: "connectors" } : {}),
			})
		);
		writeFileSync(join(dirname(file), "machine-id"), "smoke-machine-1234567890\\n");
		writeFileSync(join(dirname(file), "enroll-args.json"), JSON.stringify(argv));
		setTimeout(() => process.exit(0), 50);
	});
	srv.listen(0, "127.0.0.1", () => {
		const back = "http://127.0.0.1:" + srv.address().port + "/callback";
		console.error(
			"authorize-url: " + process.env.FAKE_IDP + "/authorize?client_id=opencode-enrollment&state=s&redirect_uri=" + encodeURIComponent(back)
		);
	});
	setTimeout(() => process.exit(1), 60000);
} else if (cmd === "engine") {
	// galopin engine install goose|vibe: nothing is downloaded, the engine appears beside this file
	// after FAKE_ENGINE_DELAY_MS, as a download takes its time; engine.pid names the process
	const [, , , , engine] = process.argv;
	writeFileSync(join(dirname(process.argv[1]), "engine.pid"), String(process.pid));
	process.on("SIGTERM", () => process.exit(1));
	await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ENGINE_DELAY_MS ?? 0)));
	const file =
		engine === "vibe"
			? join(dirname(process.argv[1]), "galopin-vibe", "venv", "bin", "python")
			: join(dirname(process.argv[1]), "galopin-goose", "goose");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "");
	process.exit(0);
} else if (cmd === "browser" && process.env.FAKE_GALOPIN_BROWSER_OK === "1") {
	process.exit(0);
} else if (cmd !== "files") {
	const r = spawnSync(${JSON.stringify(realGalopin)}, process.argv.slice(2), { stdio: "inherit" });
	process.exit(r.status ?? 1);
}
if (cmd === "files") {
const args = [];
for (let i = 0; i < rest.length; i++) rest[i] === "--creds" ? i++ : args.push(rest[i]);
const f = ${JSON.stringify(store)};
let list = JSON.parse(readFileSync(f, "utf8"));
const path = args.find((a) => !a.startsWith("--"));
if (sub === "list")
	console.log(
		JSON.stringify({
			folders: list.map((d) => ({ kind: "folder", ...d, missing: !existsSync(d.path) })),
		})
	);
else {
	if (sub === "add") list.push({ path, write: args.includes("--write") });
	else if (sub === "remove") list = list.filter((d) => d.path !== path);
	else if (sub === "set")
		list = list.map((d) => (d.path === path ? { ...d, write: args.includes("--write") } : d));
	// renamed into place: the test polls this file and must never read half of it
	writeFileSync(f + ".tmp", JSON.stringify(list));
	renameSync(f + ".tmp", f);
}
}
`
	);
	chmodSync(file, 0o755);
}
