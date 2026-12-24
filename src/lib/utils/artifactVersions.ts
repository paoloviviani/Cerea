import type { z } from "zod";
import type { deleteOlderArtifactVersionsEndpoint } from "#lib/api/v3/artifacts.ts";
import { apiV3 } from "#lib/utils/apiV3.ts";

type Answer = z.output<typeof deleteOlderArtifactVersionsEndpoint.response>;

/** What "Delete older versions" answered. Counts only. */
export type DeleteOlderResult = Omit<Answer, "web"> & {
	/** Every deleted version of the conversation, as the registries' keys. */
	pruned: string[];
};

export async function deleteOlderVersions(input: {
	conversationId: string;
	identifier: string;
	leafMessageId?: string;
}): Promise<DeleteOlderResult> {
	const params = new URLSearchParams({ identifier: input.identifier });
	if (input.leafMessageId) params.set("leafId", input.leafMessageId);
	const { web, ...counts } = await apiV3<Answer>(
		`/conversations/${input.conversationId}/artifacts/older-versions?${params}`,
		{ method: "DELETE" }
	);
	return { ...counts, pruned: (web?.pruned as string[] | undefined) ?? [] };
}
