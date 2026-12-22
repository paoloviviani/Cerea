import type * as childProcess from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { deflateSync, createDeflate } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { INSPECT_MEMORY_BUDGET_BYTES, inspectPdf } from "./inspect";
import { emptySignatureFieldPdf, plainPdf, signedPdf } from "./testPdfs";
import { pdfReadOnlyReason } from "#lib/utils/pdfSave.ts";
import { hasSignatureByteRange } from "#lib/utils/pdfSignature.ts";

/** How the next checks start their process, and the arguments the last one was given. */
const process_ = vi.hoisted(() => ({
	fail: "" as "" | "missing" | "throws",
	args: [] as string[],
}));
vi.mock("node:child_process", async (importOriginal) => {
	const real = await importOriginal<typeof childProcess>();
	return {
		...real,
		spawn: (command: string, args: string[], options: childProcess.SpawnOptions) => {
			if (args[0] === "-e") process_.args = args;
			if (args[0] === "-e" && process_.fail === "throws") {
				throw Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" });
			}
			const run = args[0] === "-e" && process_.fail === "missing" ? "/nonexistent/node" : command;
			return real.spawn(run, args, options);
		},
	};
});

/** What the page decides for the same bytes, with the same pdf.js calls. */
async function pageReason(bytes: Buffer) {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
	try {
		return await pdfReadOnlyReason((await task.promise) as never, new Uint8Array(bytes));
	} finally {
		await task.destroy();
	}
}

/** A PDF that only mentions a byte range: a placeholder nobody filled in. */
const placeholder = () =>
	Buffer.concat([plainPdf(), Buffer.from("% /ByteRange [0 ********** ********** **********]\n")]);

describe("which PDFs are signed, in the page and on the server alike", () => {
	it.each([
		["an empty signature field", emptySignatureFieldPdf, false],
		["a placeholder byte range", placeholder, false],
		["a plain file", plainPdf, false],
		["a signature with a value", signedPdf, true],
		["a signature the form does not announce", () => signedPdf(false), true],
	])("%s", async (_name, make, signed) => {
		const bytes = make();
		expect(await inspectPdf(bytes)).toMatchObject({ ok: true, signed });
		expect(await pageReason(bytes)).toBe(signed ? "signed" : null);
	});

	it("finds a byte range only with both spans inside the file", () => {
		const range = (text: string) => hasSignatureByteRange(new TextEncoder().encode(text));
		expect(range(`/ByteRange [0 1 2 3]${" ".repeat(10)}`)).toBe(true);
		expect(range("/ByteRange [0 100 200 50]")).toBe(false);
		expect(range("/ByteRange [1 1 2 3]")).toBe(false);
	});
});

/** `megabytes` of zeros, deflated twice: a few kilobytes on the wire. */
async function doublyDeflated(megabytes: number): Promise<Buffer> {
	const deflate = createDeflate({ level: 9 });
	const chunks: Buffer[] = [];
	deflate.on("data", (chunk: Buffer) => chunks.push(chunk));
	const done = new Promise((resolve) => deflate.on("end", resolve));
	const zeros = Buffer.alloc(1024 * 1024);
	for (let i = 0; i < megabytes; i += 1) {
		if (!deflate.write(zeros)) await new Promise((resolve) => deflate.once("drain", resolve));
	}
	deflate.end();
	await done;
	return deflateSync(Buffer.concat(chunks), { level: 9 });
}

/** A PDF whose page tree is in an object stream that inflates to `megabytes`. */
async function inflatingPdf(megabytes: number): Promise<Buffer> {
	const packed = await doublyDeflated(megabytes);
	const parts: Buffer[] = [Buffer.from("%PDF-1.7\n")];
	let length = parts[0].length;
	const offsets: number[] = [];
	const add = (part: string | Buffer) => {
		const bytes = Buffer.from(part as string, "latin1");
		parts.push(bytes);
		length += bytes.length;
	};
	const object = (n: number, dictionary: string, stream?: Buffer) => {
		offsets[n] = length;
		add(`${n} 0 obj\n${dictionary}\n`);
		if (stream) {
			add("stream\n");
			add(stream);
			add("\nendstream\n");
		}
		add("endobj\n");
	};
	object(1, "<< /Type /Catalog /Pages 4 0 R >>");
	object(
		2,
		`<< /Type /ObjStm /N 1 /First 4 /Filter [/FlateDecode /FlateDecode] /Length ${packed.length} >>`,
		packed
	);
	const at = length;
	offsets[3] = at;
	// The cross-reference stream: object 4 is inside the object stream 2.
	const entries = Buffer.alloc(5 * 7);
	const entry = (n: number, type: number, field: number, last: number) => {
		entries.writeUInt8(type, n * 7);
		entries.writeUInt32BE(field, n * 7 + 1);
		entries.writeUInt16BE(last, n * 7 + 5);
	};
	entry(0, 0, 0, 65535);
	entry(1, 1, offsets[1], 0);
	entry(2, 1, offsets[2], 0);
	entry(3, 1, at, 0);
	entry(4, 2, 2, 0);
	object(3, `<< /Type /XRef /Size 5 /W [1 4 2] /Root 1 0 R /Length ${entries.length} >>`, entries);
	add(`startxref\n${at}\n%%EOF\n`);
	return Buffer.concat(parts);
}

const highWater = () =>
	Number(/VmHWM:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? 0) * 1024;

describe("a file that decompresses into far more than it is", () => {
	it.runIf(process.platform === "linux")(
		"is stopped at the memory budget, in a process of its own",
		{ timeout: 60_000 },
		async () => {
			const bomb = await inflatingPdf(1536);
			expect(bomb.length).toBeLessThan(100_000);
			const before = highWater();
			let peak = 0;
			const result = await inspectPdf(bomb, { onPeak: (bytes) => (peak = bytes) });
			expect(result).toEqual({ ok: false, reason: "not_pdf" });
			// It got to the budget and no further (one look late at most).
			expect(peak).toBeGreaterThan(INSPECT_MEMORY_BUDGET_BYTES / 2);
			expect(peak).toBeLessThan(INSPECT_MEMORY_BUDGET_BYTES + 256 * 1024 * 1024);
			// The server's own memory stayed flat.
			expect(highWater() - before).toBeLessThan(128 * 1024 * 1024);
		}
	);

	it("is also stopped at the time limit", async () => {
		expect(await inspectPdf(plainPdf(), { timeoutMs: 1 })).toEqual({
			ok: false,
			reason: "not_pdf",
		});
		expect(await inspectPdf(plainPdf())).toMatchObject({ ok: true });
	});
});

describe("a check that cannot be run", () => {
	it.each(["missing", "throws"] as const)(
		"is not called a damaged file when the process %s",
		async (fail) => {
			process_.fail = fail;
			try {
				// More than there is room for at once: each gives its place back.
				for (let i = 0; i < 4; i += 1) {
					expect(await inspectPdf(plainPdf())).toEqual({ ok: false, reason: "unavailable" });
				}
			} finally {
				process_.fail = "";
			}
			expect(await inspectPdf(plainPdf())).toMatchObject({ ok: true });
		}
	);
});

/** Running, not gone and not waiting to be reaped. */
function alive(pid: number): boolean {
	try {
		return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
	} catch {
		return false;
	}
}

describe.runIf(existsSync("/proc/self/status"))("the child keeps its own limits", () => {
	it("stops at the memory budget while the server's event loop is blocked", async () => {
		const bomb = await inflatingPdf(1536);
		const done = inspectPdf(bomb);
		// Started: the process is there and has its input.
		await new Promise((resolve) => setImmediate(resolve));
		const pids = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8");
		const tasks = pids.trim().split(" ").filter(Boolean).map(Number);
		const pid = tasks.find((id) =>
			readFileSync(`/proc/${id}/cmdline`, "utf8").includes("pdf.mjs")
		) as number;
		expect(pid).toBeDefined();
		// Nothing here runs but this loop: no timer of the server can look at the child.
		let peak = 0;
		const until = Date.now() + 8_000;
		while (alive(pid) && Date.now() < until) {
			const rss = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
			peak = Math.max(peak, Number(rss?.[1] ?? 0) * 1024);
		}
		expect(peak).toBeLessThan(INSPECT_MEMORY_BUDGET_BYTES + 256 * 1024 * 1024);
		expect(alive(pid)).toBe(false);
		expect(await done).toEqual({ ok: false, reason: "not_pdf" });
	}, 60_000);

	/** The check's process started by hand, given input that never ends. */
	async function childArgs(timeoutMs: number): Promise<string[]> {
		await inspectPdf(plainPdf(), { timeoutMs });
		return process_.args;
	}

	it("ends at its own time limit", async () => {
		const args = await childArgs(500);
		const child = spawn(process.execPath, args, { env: {}, stdio: "pipe" });
		const signal = await new Promise((resolve) => child.once("exit", (_code, s) => resolve(s)));
		expect(signal).toBe("SIGKILL");
	}, 20_000);

	it("ends when the server that started it has gone", async () => {
		const args = await childArgs(60_000);
		// A stand-in server that starts the check, says which process it is and goes.
		const server = `
			const { spawn } = require("node:child_process");
			const args = JSON.parse(process.argv[1]);
			args[args.length - 1] = String(process.pid);
			const child = spawn(process.execPath, args, { stdio: ["inherit", "ignore", "ignore"] });
			process.stdout.write(String(child.pid), () => setTimeout(() => process.exit(0), 300));
		`;
		// Its input stays open, held here: the check does not end by reading to the end of it.
		const stand = spawn(process.execPath, ["-e", server, "--", JSON.stringify(args)], {
			stdio: ["pipe", "pipe", "ignore"],
		});
		let said = "";
		stand.stdout?.on("data", (chunk) => (said += chunk));
		await new Promise((resolve) => stand.once("exit", resolve));
		const pid = Number(said);
		expect(pid).toBeGreaterThan(0);
		try {
			await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
		} finally {
			if (alive(pid)) process.kill(pid, "SIGKILL");
			stand.stdin?.destroy();
		}
	}, 20_000);
});
