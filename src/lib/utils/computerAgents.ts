/**
 * Which of a computer's agents something is about. A galopin with several reports each as a
 * backend in `hello`, the default first; an older one reports just the one it runs.
 */
import { engineKey } from "#lib/utils/engineLabel.ts";

export interface AgentBackend {
	id: string;
	engine?: string;
}

/** The agent `id` names, else the computer's default. */
export function backendOf<T extends AgentBackend>(
	device: { backends?: T[] } | null | undefined,
	id?: string | null
): T | undefined {
	const backends = device?.backends ?? [];
	return backends.find((b) => b.id === id) ?? backends[0];
}

/** `id` when the computer runs that agent; undefined leaves the choice to its default. */
export function runningBackendId(
	device: { backends?: AgentBackend[] } | null | undefined,
	id: string | null | undefined
): string | undefined {
	return device?.backends?.some((b) => b.id === id) ? (id ?? undefined) : undefined;
}

/** The name galopin files an agent under (`opencode`, `vibe`, `goose`). */
export function engineOf(backend: AgentBackend): string | undefined {
	if (backend.engine) return backend.engine;
	const key = engineKey(backend.id);
	return key === "other" ? undefined : key;
}

/** The running backend of an agent by galopin's name for it; no name is the default. */
export function backendForEngine<T extends AgentBackend>(
	device: { backends?: T[] } | null | undefined,
	engine: string | null | undefined
): T | undefined {
	return engine ? device?.backends?.find((b) => engineOf(b) === engine) : device?.backends?.[0];
}

/** Whether a session of the agent can be held to Plan. galopin says when it cannot. */
export function planOffered(
	device:
		{ backends?: Array<{ id: string; capabilities?: { plan?: boolean } }> } | null | undefined,
	backendId: string | null | undefined
): boolean {
	const backend = backendId
		? device?.backends?.find((b) => b.id === backendId)
		: device?.backends?.[0];
	return backend?.capabilities?.plan !== false;
}
