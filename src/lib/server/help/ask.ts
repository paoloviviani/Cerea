import { generateFromDefaultEndpoint } from "#lib/server/generateFromDefaultEndpoint.ts";
import { models, taskModel } from "#lib/server/models.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { getReturnFromGenerator } from "#lib/utils/getReturnFromGenerator.ts";
import { formatHelpContext, searchHelpKbHybrid } from "./search";
import type { HelpAskEvent, HelpSourceCitation } from "./types";

const MAX_QUESTION_CHARS = 1500;
const MAX_SOURCES = 6;

const SYSTEM_PROMPT = [
	"You are Cerea's embedded Help Guide assistant.",
	"Answer the user's question about Cerea using ONLY the documentation passages provided below.",
	"Be concise, friendly, and practical. Use plain language and sentence case.",
	"Mention exact navigation paths (for example: Resources › Knowledge bases or Settings › Application) and keyboard shortcuts when present in the passages.",
	"When citing a passage, you may reference its number like [1] or [2].",
	"If the passages do not contain the answer, say clearly that the embedded guide does not cover that topic yet instead of guessing.",
].join(" ");

export function resolveHelpModelId(requestedModelId?: string): string | undefined {
	if (requestedModelId) {
		const found = models.find((m) => m.id === requestedModelId);
		if (found) return found.id;
	}
	return taskModel?.id ?? models[0]?.id;
}

export function listAvailableHelpModels(): { id: string; name: string }[] {
	return models
		.filter((m) => !m.unlisted)
		.map((m) => ({
			id: m.id,
			name: m.displayName || m.name || m.id,
		}));
}

export async function* streamHelpAnswer(params: {
	question: string;
	modelId?: string;
	history?: { role: "user" | "assistant"; content: string }[];
	locals: App.Locals | undefined;
}): AsyncGenerator<HelpAskEvent, void, undefined> {
	const question = params.question.trim().slice(0, MAX_QUESTION_CHARS);
	if (!question) {
		yield { type: "error", message: "Enter a question first." };
		return;
	}

	const hits = await searchHelpKbHybrid(question, { limit: MAX_SOURCES });
	const sources: HelpSourceCitation[] = hits.map((h) => ({
		id: h.id,
		title: h.title,
		section: h.section,
		category: h.category,
		component: h.component,
		route: h.route,
		snippet: h.snippet,
	}));

	const chosenModelId = resolveHelpModelId(params.modelId);
	yield { type: "sources", sources, modelId: chosenModelId };

	if (!chosenModelId) {
		yield { type: "fallback", reason: "no-model" };
		yield { type: "done" };
		return;
	}

	const contextBlock =
		hits.length > 0
			? formatHelpContext(hits)
			: "No matching passages were found in the embedded help knowledge base.";

	const priorMessages = (params.history ?? [])
		.slice(-4)
		.filter((m) => m.content?.trim())
		.map((m) => ({ from: m.role, content: m.content.trim().slice(0, 1200) }));

	const userPrompt = [
		"Embedded Cerea documentation passages:",
		"",
		contextBlock,
		"",
		`User question: ${question}`,
	].join("\n");

	let emittedAny = false;
	try {
		const gen = generateFromDefaultEndpoint({
			modelId: chosenModelId,
			preprompt: SYSTEM_PROMPT,
			messages: [...priorMessages, { from: "user", content: userPrompt }],
			generateSettings: { temperature: 0.2, max_tokens: 900 },
			locals: params.locals,
		});

		for await (const update of gen) {
			if (update.type === MessageUpdateType.Stream && update.token) {
				emittedAny = true;
				yield { type: "token", text: update.token };
			}
		}

		// Some non-streaming endpoints return the full text via generator return.
		if (!emittedAny) {
			const fallbackGen = generateFromDefaultEndpoint({
				modelId: chosenModelId,
				preprompt: SYSTEM_PROMPT,
				messages: [...priorMessages, { from: "user", content: userPrompt }],
				generateSettings: { temperature: 0.2, max_tokens: 900 },
				locals: params.locals,
			});
			const finalText = await getReturnFromGenerator(fallbackGen);
			if (finalText?.trim()) {
				emittedAny = true;
				yield { type: "token", text: finalText.trim() };
			}
		}
	} catch {
		if (!emittedAny) {
			yield { type: "fallback", reason: "empty-response" };
			yield { type: "done" };
			return;
		}
	}

	if (!emittedAny) {
		yield { type: "fallback", reason: "empty-response" };
	}
	yield { type: "done" };
}
