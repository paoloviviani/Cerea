import type { ReasoningEffort as Effort } from "#lib/utils/reasoningEfforts.ts";
import { taskModel, models, type ProcessedModel } from "#lib/server/models.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { EndpointMessage } from "./endpoints/endpoints";

export async function* generateFromDefaultEndpoint({
	messages,
	preprompt,
	generateSettings,
	modelId,
	model: chosen,
	reasoningEffort,
	locals,
}: {
	messages: EndpointMessage[];
	preprompt?: string;
	generateSettings?: Record<string, unknown>;
	/** Optional: use this model instead of the default task model */
	modelId?: string;
	/** Optional: run on exactly this model, which may be the caller's own and in no shared list */
	model?: ProcessedModel;
	/** Optional thinking-effort, forwarded as OpenAI `reasoning_effort` when set */
	reasoningEffort?: Effort;
	locals: App.Locals | undefined;
}): AsyncGenerator<MessageUpdate, string, undefined> {
	try {
		// The given model, else the provided modelId, else fall back to taskModel
		const model =
			chosen ?? (modelId ? (models.find((m) => m.id === modelId) ?? taskModel) : taskModel);
		// No catalogue means there is nothing to generate with: the empty-
		// catalogue boot state (operator has not added a provider yet). The
		// catch below returns "" — callers already treat that as "no
		// summary/title available", which is the honest answer here.
		if (!model) return "";
		const endpoint = await model.getEndpoint();
		const tokenStream = await endpoint({
			messages,
			preprompt,
			generateSettings,
			reasoningEffort,
			locals,
		});

		for await (const output of tokenStream) {
			// if not generated_text is here it means the generation is not done
			if (output.generated_text) {
				let generated_text = output.generated_text;
				for (const stop of [...(model.parameters?.stop ?? []), "<|endoftext|>"]) {
					if (generated_text.endsWith(stop)) {
						generated_text = generated_text.slice(0, -stop.length).trimEnd();
					}
				}
				return generated_text;
			}
			yield {
				type: MessageUpdateType.Stream,
				token: output.token.text,
			};
		}
	} catch (error) {
		return "";
	}

	return "";
}
