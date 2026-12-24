/** `/api/v3/tools`'s names as the Tools pages hold them. */
import type {
	ExtractionItem,
	ToolRunDetailItem,
	ToolRunItem,
	TranscriptItem,
} from "#lib/api/v3/tools.ts";
import type { ToolRunKind, ToolRunView } from "#lib/types/ToolRun.ts";

export function runView({ type, tool, ...run }: ToolRunItem): ToolRunView {
	return { ...run, tool: tool as ToolRunKind, mime: type };
}

/** A result, fresh or stored, under the names the pages read. */
export function shownResult(
	result: ExtractionItem | TranscriptItem | NonNullable<ToolRunDetailItem["result"]>
) {
	const { name, run, ...rest } = result as ExtractionItem;
	return {
		...rest,
		filename: name,
		mime: rest.type,
		reader: rest.documentReaderId,
		run: run ? runView(run) : null,
	};
}
