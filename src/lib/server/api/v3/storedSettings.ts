/**
 * The settings row as `/api/v3` reads it. A row can hold what no current write makes (a null or
 * mistyped entry from an older version); such a value counts as not set rather than failing the
 * answer.
 */
import type { Settings } from "#lib/types/Settings.ts";

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isString = (value: unknown): value is string => typeof value === "string";

/** The well-typed entries of a per-model record. */
export const entriesOf = <T>(
	value: unknown,
	ok: (entry: unknown) => entry is T
): Record<string, T> =>
	isPlainObject(value)
		? (Object.fromEntries(Object.entries(value).filter(([, entry]) => ok(entry))) as Record<
				string,
				T
			>)
		: {};

export const recordOf = (field: string, value: unknown) =>
	field === "reasoningEffortOverrides" ? entriesOf(value, isString) : entriesOf(value, isBoolean);

export function storedSettings(row: Settings | null) {
	const text = (value: unknown) => (isString(value) ? value : undefined);
	return {
		activeModel: text(row?.activeModel),
		reasoningEffortOverrides: entriesOf(row?.reasoningEffortOverrides, isString) as NonNullable<
			Settings["reasoningEffortOverrides"]
		>,
		multimodalOverrides: entriesOf(row?.multimodalOverrides, isBoolean),
		toolsOverrides: entriesOf(row?.toolsOverrides, isBoolean),
		reasoningOverrides: entriesOf(row?.reasoningOverrides, isBoolean),
		artifactsOverrides: entriesOf(row?.artifactsOverrides, isBoolean),
		globalSystemPrompt: text(row?.globalSystemPrompt),
		locale: text(row?.locale),
		webSearchEnabled: row?.webSearchEnabled !== false,
		toolApprovalPolicy: text(row?.toolApprovalPolicy) as Settings["toolApprovalPolicy"],
		memoryEnabled: row?.memoryEnabled === true,
		relayedCoordinationEnabled: row?.relayedCoordinationEnabled !== false,
		showRedactionValues: row?.showRedactionValues === true,
		locationMode: row?.locationMode,
		locationPlace: text(row?.locationPlace),
		pushEvents: entriesOf(row?.pushEvents, isBoolean),
		billingOrganization: text(row?.billingOrganization),
		documentReader: text(row?.documentReader),
	};
}
