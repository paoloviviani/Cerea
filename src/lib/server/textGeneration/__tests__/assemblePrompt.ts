/**
 * The system prompt and tool definitions of an ordinary team-preset chat, assembled from the real
 * modules. Shared by the prompt size budget and the hand-off eval's emitter. The caller declares
 * the mocks (`vi.mock` is per spec file): logger, config, database, fetching, documents client.
 */
export async function assemble(options: { backgroundTasks?: boolean } = {}) {
	const { getEnabledBuiltinTools } = await import("../builtinTools");
	const { resolvePreprompt } = await import("../preprompt");
	const { buildToolPreprompt } = await import("../utils/toolPrompt");
	const { UNTRUSTED_SYSTEM_LINE } = await import("../untrusted");
	const skills = await import("#lib/server/skills/service.ts");
	const { buildSkillsPreprompt } = await import("#lib/server/skills/prompt.ts");
	const { getCapabilities } = await import("#lib/server/documents/client.ts");
	const { ObjectId } = await import("mongodb");

	const builtins = getEnabledBuiltinTools({
		conv: { _id: new ObjectId(), webSearch: true } as never,
		toolsEnabled: true,
		askUserQuestionEnabled: true,
		memoryEnabled: false,
		webSearchEnabled: true,
		searchModelIds: ["search-1"],
		searchBackends: [],
		allowedFetchUrls: new Set<string>(),
		token: "x",
		documentCapabilities: (await getCapabilities()) ?? undefined,
		modelSeesImages: true,
		modelArtifacts: { supportsArtifacts: true, supportsTools: true },
		delegation: { models: [{ id: "m1", name: "Model one" } as never] },
		...(options.backgroundTasks ? { backgroundTasks: true as const } : {}),
		scheduling: { timezone: "Europe/Paris" },
	} as never);
	builtins.push(skills.skillLoadBuiltin, skills.skillLoadFileBuiltin);
	const definitions = builtins.map((tool) => tool.definition);
	const skillsIndex = buildSkillsPreprompt(
		skills
			.listAdminSkills()
			.map((s) => ({ name: s.name, description: s.description, owner: "admin" as const })),
		[]
	);
	const system = [
		UNTRUSTED_SYSTEM_LINE,
		buildToolPreprompt(definitions as never, "Europe/Paris", builtins as never, {
			artifacts: false,
			artifactsMode: "tool",
			fileRefs: true,
		}),
		resolvePreprompt({
			supportsArtifacts: true,
			supportsTools: true,
			forceTools: true,
			skillsPreprompt: skillsIndex,
			timezone: "Europe/Paris",
			now: new Date("2026-12-11T10:00:00Z"),
		}) ?? "",
	].join("\n\n");
	return { builtins, definitions, system, skills };
}
