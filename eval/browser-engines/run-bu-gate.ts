/* eslint-disable */
import { spawn } from "node:child_process";
import { startEval } from "./fixtures.ts";
const here = import.meta.dirname;
const fx = await startEval();
const p = spawn(`${here}/.venv/bin/python`, ["-I", `${here}/run-bu-gate.py`], {
	env: { ...process.env, BASE: fx.base, CHROME: `${here}/chrome-nosandbox.sh`, PYTHONPATH: "" },
	stdio: ["ignore", "pipe", "pipe"],
});
let out = "",
	err = "";
p.stdout.on("data", (d) => (out += d));
p.stderr.on("data", (d) => (err += d));
await new Promise((r) => p.on("exit", r));
console.log(out.trim().split("\n").pop());
if (!out) console.log(err.slice(-800));
console.log(
	"saves on the server:",
	JSON.stringify(fx.spa.saves.map((s) => [s.month, s.description]))
);
await fx.close();
process.exit(0);
