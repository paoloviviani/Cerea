import { MetricsServer } from "#lib/server/metrics.ts";
import { appConfig } from "#lib/server/appConfig.ts";

export async function GET() {
	if (!appConfig.METRICS_ENABLED) {
		return new Response("Not Found", { status: 404 });
	}

	const payload = await MetricsServer.getInstance().render();

	return new Response(payload, {
		status: 200,
		headers: {
			"Content-Type": "text/plain; version=0.0.4",
			"Cache-Control": "no-store",
		},
	});
}
