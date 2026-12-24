/** Every enabled provider's sections in one report, for `/api/v2/usage` and `/api/v3/usage`. */
import { logger } from "#lib/server/logger.ts";
import { usageProviders } from "./registry.ts";
import type { UsageContext, UsageReport, UsageSection } from "./types.ts";

export async function usageReport(locals: App.Locals): Promise<UsageReport> {
	const ctx: UsageContext = { locals };
	const sections: UsageSection[] = [];

	for (const provider of usageProviders) {
		if (provider.isEnabled && !provider.isEnabled(ctx)) continue;
		try {
			const report = await provider.getReport(ctx);
			sections.push(...report.sections);
		} catch (err) {
			// A provider is expected to catch its own failures (see
			// pystinoProvider.ts) and report them as a section `error`; this is
			// the backstop for one that does not, so one broken provider still
			// cannot take the rest of the tab down with it.
			logger.error({ err, provider: provider.id }, "usage provider threw");
			sections.push({
				title: provider.id,
				entries: [],
				error: "Usage is temporarily unavailable.",
			});
		}
	}

	return { sections };
}
