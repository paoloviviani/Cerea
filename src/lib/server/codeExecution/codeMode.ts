import { codeModeSwitchOn } from "#lib/server/codeMode.ts";
import { executionBackend } from "./backend";

/**
 * Whether code mode is on for this deployment right now (ADR 0141): the administrator's switch is
 * on, and `execute_code` runs on the server sandbox (the browser's Pyodide worker never gets it).
 * Read each turn, so a switch flipped in Administration applies to the next message.
 */
export function codeModeAvailable(abilities?: readonly string[]): boolean {
	if (!codeModeSwitchOn()) return false;
	const backend = executionBackend(abilities);
	return backend.kind === "server" && backend.toolOffered();
}
