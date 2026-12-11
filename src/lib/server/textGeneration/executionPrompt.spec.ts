import { describe, expect, it } from "vitest";
import {
	EXECUTION_SYSTEM_PROMPT,
	executionSystemPrompt,
	injectExecutionPrompt,
} from "./executionPrompt";

/**
 * Two honest channels over one engine, plus the file-deliverable convention:
 * when the user asks for a file, the file is the deliverable and the model
 * must not narrate a run-it-yourself ritual (base64 pastes, local installs) —
 * the app surfaces the download itself. When the user asks for code,
 * presentation is unchanged.
 */
describe("execution prompt", () => {
	it("teaches the output folder rule: only /mnt/output files are deliverables, scratch is not", () => {
		expect(EXECUTION_SYSTEM_PROMPT).toContain(
			"Only files saved under `/mnt/output/` are offered as downloads"
		);
		expect(EXECUTION_SYSTEM_PROMPT).toContain("scratch and never shown");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("They stay available when the sandbox restarts");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("/mnt/output/name.png");
	});

	it("says every file of the conversation is mounted as its latest version, and earlier ones are not", () => {
		expect(EXECUTION_SYSTEM_PROMPT).toContain(
			"Every file of the conversation is an input at `/mnt/data/<name>`"
		);
		expect(EXECUTION_SYSTEM_PROMPT).toContain("earlier versions are not mounted");
	});

	it("tells file-deliverables apart from code-deliverables", () => {
		expect(EXECUTION_SYSTEM_PROMPT).toContain("the file is the deliverable, not the code");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("Do not paste base64");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("the code is the deliverable");
	});

	it("routes text files to direct emission and binary ones to the sandbox", () => {
		// Two paths, one per file kind. The text path is verbatim emission: no
		// wrapper code, no sandbox — the block IS the file, which also makes it
		// ordinary message content that survives reload, export and share
		// links, unlike sandbox files that die with the page.
		expect(EXECUTION_SYSTEM_PROMPT).toContain("There are two paths");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("you can author verbatim");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("```markdown title=report.md");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("the file itself, verbatim, with no code around it");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("do not wrap such a file in Python");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("downloadable file card");
		// The sandbox path keeps its contract, scoped to binary/computed files.
		expect(EXECUTION_SYSTEM_PROMPT).toContain("binary or computed file");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("save it under `/mnt/output/`");
		// The superseded single-path wording is gone: a file request must not
		// read as "always write Python that writes the file".
		expect(EXECUTION_SYSTEM_PROMPT).not.toContain(
			"the file is the deliverable, not the code: write it to the working directory"
		);
		expect(EXECUTION_SYSTEM_PROMPT).not.toContain("anything they will download or open");
		// Figures are captured automatically; reuse needs an explicit savefig.
		expect(EXECUTION_SYSTEM_PROMPT).toContain('plt.savefig("/mnt/output/name.png")');
		// The no-phantom-files rule survives the rewording, path-independent.
		expect(EXECUTION_SYSTEM_PROMPT).toContain("Only ever describe files you actually produced");
		expect(EXECUTION_SYSTEM_PROMPT).not.toContain(
			"Only ever describe files your code block actually wrote"
		);
	});

	it("keeps the standing code-block contract intact", () => {
		expect(EXECUTION_SYSTEM_PROMPT).toContain("executed automatically");
		expect(EXECUTION_SYSTEM_PROMPT).toContain(
			"You do NOT see the code block's execution output yourself"
		);
		expect(EXECUTION_SYSTEM_PROMPT).toContain("no network access");
	});

	it("prefers the vendored document packages over hand-built OOXML for binary files", () => {
		expect(EXECUTION_SYSTEM_PROMPT).toContain("using the format's proper package");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("over hand-built OOXML or manual zipfile surgery");
	});

	it("describes the two channels honestly, and leaves the call contract to the tool description", () => {
		expect(EXECUTION_SYSTEM_PROMPT).toContain("execute_code, when YOU need a result");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("You see the output and may iterate");
		// The unavailable fallback, the truncation and the "$file" hand-off are the tool's own
		// (executeCodeTool.spec.ts); said once.
		expect(EXECUTION_SYSTEM_PROMPT).not.toContain("execution environment is unavailable");
		expect(EXECUTION_SYSTEM_PROMPT).not.toContain("Run button");
	});

	it("warns against putting title= on Python meant to be executed", () => {
		// title= always names a file path regardless of language, so a
		// ```python title=script.py block renders as a downloadable source file,
		// never as something that runs — the same confusion the execute_code
		// fallback above must avoid.
		expect(EXECUTION_SYSTEM_PROMPT).toContain(
			"Never put `title=` on a Python block you want executed"
		);
	});

	it("leaves 'call it through function calling' to the guidance for smaller models", () => {
		// `MODEL_GUIDANCE.functionCalling` (utils/toolPrompt.ts).
		expect(EXECUTION_SYSTEM_PROMPT).not.toContain("function-calling mechanism");
	});

	it("states which packages are installable and which need the person's opt-in", () => {
		// Rung (a): the vendored office packages (and anything else already in
		// this runtime's package lock) install same-origin, unconditionally.
		expect(EXECUTION_SYSTEM_PROMPT).toContain("micropip.install(");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("python-docx");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("openpyxl");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("pypdf");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("python-pptx");
		// Every vendored wheel is named, so a model doesn't conclude one is missing
		// from a failed plain import (it happened with reportlab on a flat PDF form).
		for (const pkg of ["xlsxwriter", "reportlab", "seaborn"]) {
			expect(EXECUTION_SYSTEM_PROMPT).toContain(pkg);
		}
		expect(EXECUTION_SYSTEM_PROMPT).toContain("a plain `import` fails before the install");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("numpy, pandas");
		// Rung (c): everything else on PyPI is gated on the person's own setting,
		// never framed as something they should install themselves.
		expect(EXECUTION_SYSTEM_PROMPT).toContain("Install packages from PyPI");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("not proof the package doesn't exist");
		// Installing a package is not the same as reaching the network at run
		// time — that stays impossible regardless of which packages are in.
		expect(EXECUTION_SYSTEM_PROMPT).toContain("no sockets, no urllib, no requests to any URL");
	});

	it("tells the model to install before importing, since the names differ", () => {
		// Recorded live twice: the model wrote `from docx import Document` with
		// no install and got ModuleNotFoundError. The runtime now auto-installs
		// a run's own imports too (pyodide.worker.ts), but the prompt belt still
		// teaches the model the correct order and that the names differ.
		expect(EXECUTION_SYSTEM_PROMPT).toContain("Install before importing");
		expect(EXECUTION_SYSTEM_PROMPT).toContain('micropip.install("python-docx")');
		expect(EXECUTION_SYSTEM_PROMPT).toContain("the package name differs from the import name");
	});

	it("teaches the self-healing doctrine: translate non-Python steps, prefer the real package", () => {
		expect(EXECUTION_SYSTEM_PROMPT).toContain("Self-healing");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("bash, a shell one-liner, Node");
		expect(EXECUTION_SYSTEM_PROMPT).toContain("translate it into equivalent Python");
	});

	it("server engine: execute_code has its packages preinstalled and cannot install; the browser keeps micropip", () => {
		const server = executionSystemPrompt(
			"in the person's browser (Pyodide, WebAssembly)",
			"server"
		);
		// The real rule for the tool: nothing to install, import directly.
		expect(server).toContain("already installed");
		expect(server).toContain("Nothing can be installed there (no micropip, no pip, no network)");
		for (const pkg of ["numpy", "pandas", "scipy", "scikit-learn", "python-docx", "reportlab"]) {
			expect(server).toContain(pkg);
		}
		// The tool's own claim, said once, never an instruction to install for it.
		expect(server).not.toContain("Install before importing: ");
		expect(server).not.toContain("a plain `import` fails before the install");
		// Code blocks still run in the browser, where micropip is the way.
		expect(server).toContain("Code blocks run in the person's browser");
		expect(server).toContain("micropip");
		// The default (browser) prompt is unchanged.
		expect(executionSystemPrompt()).toBe(EXECUTION_SYSTEM_PROMPT);
		expect(EXECUTION_SYSTEM_PROMPT).toContain("Install before importing");
		expect(EXECUTION_SYSTEM_PROMPT).not.toContain("on the server");
	});

	it("injects the server variant when asked", () => {
		expect(injectExecutionPrompt("base", undefined, "server")).toContain(
			"execute_code runs in a sandbox on the server"
		);
	});

	it("injects the convention with the prompt", () => {
		expect(injectExecutionPrompt("Be brief.")).toContain("the file is the deliverable");
		expect(injectExecutionPrompt(undefined)).toContain("the file is the deliverable");
	});
});
