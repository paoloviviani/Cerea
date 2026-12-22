/**
 * Which computers may be driven as coding-agent machines.
 *
 * A connectors-only machine (`hello.machine.mode === "connectors"`, PROTOCOL.md §10.2) arrives
 * `paired` at its first hello, with no Confirm (appPairing.ts). The mode is a claim of the client,
 * so `status === "paired"` alone no longer says "a person looked at this machine as a coding
 * agent": every path that starts or drives a session, a workspace, a terminal, a file operation,
 * a schedule or a chat agent tool also asks that the computer is not a connectors one. This module
 * is the one place for that rule.
 */
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { machineMode } from "#lib/types/machineProtocol.ts";

/** A mongo filter fragment: rows that are not connectors machines (a row with no `machine` is an agent one). */
export const AGENT_DEVICE_FILTER = { "machine.mode": { $ne: "connectors" } } as const;

/** Whether the stored row is a connectors machine. */
export function isConnectorsDevice(device: Pick<CodeDevice, "machine">): boolean {
	return machineMode(device.machine) === "connectors";
}

/** The refusal's words, shared by the callers that need one. */
export const CONNECTORS_ONLY_REFUSAL = "That computer only offers connectors, not coding agents.";
