import { config, ready } from "$lib/server/config";
import { logger } from "$lib/server/logger";
import { registerMachineUpgrade } from "$lib/server/code/machineServer";
import { startMachineRevalidationLoop } from "$lib/server/code/machines";
import { startRelaySweepLoop } from "$lib/server/code/relay/tickets";
import { warnIfRelayNeedsSingleReplica } from "$lib/server/code/relay/boot";
import "$lib/server/code/scheduleAgentExecutor";
import "$lib/server/schedules/chatScheduleExecutor";
import { registerReviewTester } from "$lib/server/agentReview";
import { makeReviewTester } from "$lib/server/review/tester";
import { ScheduleRunner } from "$lib/server/schedules/scheduler";
import { initExitHandler } from "$lib/server/exitHandler";
import { assertModelModeValid } from "$lib/server/modelMode";
import { assertOcrConfigValid } from "$lib/server/files/extractDocument";
import { configuredBackend } from "$lib/server/fetching";
import { checkAndRunMigrations } from "$lib/migrations/migrations";
import { refreshConversationStats } from "$lib/jobs/refresh-conversation-stats";
import { loadMcpServersOnStartup } from "$lib/server/mcp/registry";
import { startCatalogRefresh } from "$lib/server/mcp/catalogCache";
import { offeredEnvServers } from "$lib/server/mcp/deploymentModes";
import { AbortedGenerations } from "$lib/server/abortedGenerations";
import { GenerationReaper } from "$lib/server/generation/reaper";
import { ParkedCallSweeper } from "$lib/server/generation/parkedSweeper";
import { OrphanSweeper } from "$lib/server/knowledge/orphanSweep";
import { failInterruptedIngests } from "$lib/server/knowledge/service";
import { backfillApprovalResumes } from "$lib/server/generation/roundJoin";
import { ToolApprovalSweeper } from "$lib/server/generation/toolApprovalSweeper";
import { DeliverableReaper } from "$lib/server/execution/deliverables";
import { adminTokenManager } from "$lib/server/adminToken";
import { MetricsServer } from "$lib/server/metrics";
import { logExecutionBackendAtBoot } from "$lib/server/codeExecution/backend";
import { logSandboxAtBoot } from "$lib/server/sandbox/boot";
import { logCloudAtBoot } from "$lib/server/sandbox/cloudBoot";
import { startSandboxHealthWatch } from "$lib/server/codeExecution/sandboxHealth";
import { logEuroOfficeAtBoot } from "$lib/server/euroOffice/config";
import { euroOfficeHealth } from "$lib/server/euroOffice/health";

export async function initServer(): Promise<void> {
	// Wait for config to be fully loaded
	await ready;
	const bootedAt = new Date();

	// A direct OCR endpoint with no model named would otherwise surface as a
	// 503 on somebody's first attachment; this fails the boot instead.
	assertOcrConfigValid();

	// One mode, never a mix (#16): personal tokens to the gateway only, or one
	// shared key to one endpoint. Refuses to boot on a mix, naming the setting.
	const mode = assertModelModeValid(config);
	logger.info({ mode }, "[models] Model mode");
	logExecutionBackendAtBoot();
	// The Office editor (a connected Euro-Office server): one line saying it is on, or what to
	// change when a half-set configuration keeps it off. Never a reason to refuse to boot.
	logEuroOfficeAtBoot(logger);
	// Ask once now, so pages know from the start whether the server is up (and an outage is in the log).
	void euroOfficeHealth().catch(() => undefined);
	logSandboxAtBoot();
	logCloudAtBoot();
	// So `execute_code` knows whether the server sandbox is usable: probe now, keep probing with
	// backoff while a configured manager is not up yet, and log the decision once it is known.
	void startSandboxHealthWatch()
		.then(() => logExecutionBackendAtBoot())
		.catch((err) => logger.warn({ err }, "[sandbox] start-up probe failed"));

	logger.info("Starting server...");
	initExitHandler();

	// The machine link's WebSocket upgrade (`/api/v2/code/machine`) is wired
	// one layer below SvelteKit, on the raw http.Server `server.js` creates
	// (adapter-node's `handler` only speaks HTTP) — see `machineServer.ts`'s
	// header for why. Registering here, rather than at module load, keeps
	// the symbol's function from going live before config/DB are ready.
	registerMachineUpgrade();
	// ADR 0093 §4.7: re-check every live machine link against the gateway
	// every 60s, independent of the machine's own token-renewal cadence.
	startMachineRevalidationLoop();
	// Relayed coordination (ADR 0121): expired approval tickets are audited as such, and a
	// deployment with several chat replicas is warned that the feature needs one.
	startRelaySweepLoop();
	warnIfRelayNeedsSingleReplica();
	// The reviewer's save-time test: the admin route refuses an untested change once this is set.
	registerReviewTester(makeReviewTester());

	if (config.METRICS_ENABLED === "true") {
		MetricsServer.getInstance();
	}

	checkAndRunMigrations();
	refreshConversationStats();

	// Load MCP servers at startup
	loadMcpServersOnStartup();
	// What each `.env` server offers, for the assistant's list of connectors it can load.
	// Only what the deployment offers (not Off), read afresh each time.
	startCatalogRefresh(offeredEnvServers);

	// Init AbortedGenerations refresh process
	AbortedGenerations.getInstance();

	// Finalize generations whose pod died mid-run.
	GenerationReaper.getInstance();
	ParkedCallSweeper.getInstance();
	// Deny-timeout for the tool-approval gate (ADR 0075): fails closed when
	// nobody answers, rather than parking the turn forever.
	ToolApprovalSweeper.getInstance();
	// Approvals answered just before an upgrade: the server applies them now (C155).
	void backfillApprovalResumes().catch((err) =>
		logger.error({ err }, "[approval] backfill of answered approvals failed")
	);
	// 30-day retention for persisted execute_code deliverables (ADR 0073's amendment).
	DeliverableReaper.getInstance();
	// Daily backstop for the knowledge pipeline's deleteDerived: orphan
	// chunks, unattached uploads, transcripts of deleted conversations.
	OrphanSweeper.getInstance();
	// Scheduled actions: the "agent" executor registers itself on import above; the
	// loop claims due schedules every 30s (off entirely with CHAT_SCHEDULES_ENABLED=false).
	ScheduleRunner.getInstance();
	// A restart strands in-flight background ingests with no token to re-drive
	// them: fail whatever was still pending before this boot began, so the
	// list says what happened instead of spinning forever. Not awaited — the
	// rows will read failed whenever the screens next ask.
	failInterruptedIngests(bootedAt)
		.then((failed) => {
			if (failed > 0) logger.info({ failed }, "knowledge_interrupted_ingests_failed");
		})
		.catch((err) => logger.warn({ err }, "knowledge_interrupted_ingests_unmarked"));

	// Diagnostic only — logged once, never cached or trusted as a gate. The
	// renderer's own container healthcheck has a 60-second start period, so
	// this chat routinely finishes booting before it is ready; treating this
	// boot-time read as durable would report a healthy stack as broken until
	// a restart (ADR 0079). Whether `web_fetch_structured` is offered is
	// decided per-turn instead, against a short-lived cache
	// (`probePlaywrightHealth`), never against this snapshot. Not awaited:
	// a slow or absent renderer must not hold up the rest of boot.
	if (configuredBackend() === "playwright") {
		import("$lib/server/fetching/playwright")
			.then((m) => m.probePlaywrightHealth())
			.then((health) =>
				logger.info(
					{ reachable: health.reachable, reason: health.reason },
					"playwright_renderer_boot_check"
				)
			)
			.catch((err) => logger.warn({ err }, "playwright_renderer_boot_check_failed"));
	}

	adminTokenManager.displayToken();
}
