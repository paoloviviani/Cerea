/**
 * Whether the client that asked for a reply can run Python (ADR 0169, section 9). Absent means an
 * older stored reply or a headless run, which keeps the deployment's behaviour; a list without
 * `python`, an empty one too, means it cannot.
 */
export function runsPython(abilities: readonly string[] | undefined): boolean {
	return abilities === undefined || abilities.includes("python");
}
