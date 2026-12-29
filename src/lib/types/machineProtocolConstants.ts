/**
 * The plain values of the machine protocol (constants and pure helpers), kept apart from
 * `machineProtocol.ts` on purpose: that module builds every zod schema at load, and a
 * bundler cannot drop them, so client code that imports a constant from it would ship all of
 * them. Client code imports from here; `machineProtocol.ts` re-exports everything, so server
 * code and the specs are unchanged. No import of zod, and only type imports of the schemas.
 */

import type { AutoClasses, Machine, PermissionMode } from "./machineProtocol.ts";

/** The coordination tools `session.grantCoordination` accepts (§6): the only
 * keys it takes, in the order Cerea lists them. */
export const COORDINATION_KEYS = [
	"session_list",
	"session_read",
	"session_send",
	"session_spawn",
] as const;
export type CoordinationKey = (typeof COORDINATION_KEYS)[number];

/** The eight permission classes of a machine's policy (ADR 0107). */
export const PERMISSION_CLASSES = [
	"edit",
	"command",
	"web",
	"outside",
	"secrets",
	"agents",
	"tools",
	"loop",
] as const;
export type PermissionClass = (typeof PERMISSION_CLASSES)[number];

export type MachineMode = "agent" | "connectors";

/** A hello's mode: anything but "connectors" (absent, null, a mode this build does not know)
 * reads as an agent machine. */
export function machineMode(machine: Machine | undefined | null): MachineMode {
	return machine?.mode === "connectors" ? "connectors" : "agent";
}

export const PERMISSION_MODES: readonly PermissionMode[] = ["deny", "ask", "allow"];

/**
 * What the composer and a project's agent profile offer (ADR 0109 amendment): Plan · Ask · Auto ·
 * Allow. Auto is the wire word `ask` plus the per-class map (`autoClasses`, PROTOCOL.md §6): the
 * map's presence makes the session Auto, and `permissionMode` stays "ask". Allow is `allow` with
 * no map: hands off apart from the machine's fixed floor.
 */
export type PermissionStep = "deny" | "ask" | "auto" | "allow";
export const PERMISSION_STEPS: readonly PermissionStep[] = ["deny", "ask", "auto", "allow"];

/** The wire word and map a step stands for; `auto` needs the user's map. */
export function stepToWire(
	step: PermissionStep,
	autoClasses: AutoClasses | undefined
): { mode: PermissionMode; autoClasses?: AutoClasses } {
	if (step === "auto") return { mode: "ask", ...(autoClasses ? { autoClasses } : {}) };
	return { mode: step };
}

/** The step a session reads as: `allow` with a map is Auto, without one Allow. */
export function stepOf(
	mode: PermissionMode | undefined | null,
	autoClasses: AutoClasses | undefined | null
): PermissionStep | null {
	if (!mode) return null;
	// The map's presence (even empty) is Auto; it is only ever sent with the word `ask`.
	if (mode === "ask" && autoClasses) return "auto";
	return mode;
}

/** WS subprotocol and endpoint path from the spec's §3. */
export const MACHINE_PROTOCOL = "pystino-machine.v1";
export const MACHINE_PATH = "/api/v2/code/machine";

/** The browser extension's endpoint (§10.9, ADR 0149), and the pipe's protocol number:
 * `welcome.features.browserPipe`. The extension's ID is in `browserExtension.ts`. */
export const BROWSER_PATH = "/api/v2/code/browser";
export const BROWSER_PIPE_VERSION = 1;
/** The version of Playwright's extension protocol the pipe carries (`browser.open`). */
export const BROWSER_PROTOCOL_VERSION = 3;
/** The most one pipe message may weigh, in bytes (§10.9). */
export const MAX_BROWSER_MESSAGE_BYTES = 32 * 1024 * 1024;

/** The browser-facing terminal WebSocket (§9.6, ADR 0090 §5): a single-use
 * ticket in the query string, redeemed at the upgrade. */
export const TERMINAL_PATH = "/api/v2/code/terminal";

export const BIN_TERM_OUTPUT = 0x01;
export const BIN_TERM_INPUT = 0x02;
export const BIN_TERM_ACK = 0x03;

export const MAX_CHANNEL_ID_LEN = 32;
export const MAX_OUTPUT_FRAME_PAYLOAD = 32 * 1024;
export const MAX_INPUT_FRAME_PAYLOAD = 16 * 1024;

/** The most profiles a machine keeps, and the shape a name must have: the
 * machine enforces both, the panel only mirrors them to say so early. */
export const MAX_DELEGATE_PROFILES = 32;
export const DELEGATE_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Opencode plugin package specifiers (npm package or git URL): bounded and never starting with
 * "-" so a package specifier can never be read as a CLI flag. */
export const MAX_SESSION_PLUGINS = 16;
export const MAX_PLUGIN_NAME_LEN = 200;

export function isValidPluginSpec(spec: string): boolean {
	if (!spec || spec.length > MAX_PLUGIN_NAME_LEN || spec.startsWith("-")) return false;
	for (let i = 0; i < spec.length; i++) {
		const code = spec.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) return false;
	}
	return true;
}

/** Splits comma-, newline- or space-separated plugin specifiers, trimming and deduplicating. */
export function parsePluginList(raw: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const part of raw.split(/[\s,]+/)) {
		const item = part.trim();
		if (!item || seen.has(item)) continue;
		seen.add(item);
		out.push(item);
	}
	return out;
}
