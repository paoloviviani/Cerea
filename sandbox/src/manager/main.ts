import { loadConfig, ConfigError } from "./config.ts";
import { FileAudit } from "./audit.ts";
import { DockerClient } from "./docker.ts";
import { LeaseManager } from "./leases.ts";
import { MachineManager } from "./machines.ts";
import { createApi } from "./api.ts";
import { logLine } from "../shared/http.ts";

async function main() {
	let config;
	try {
		config = loadConfig();
	} catch (err) {
		if (err instanceof ConfigError) {
			logLine({ level: "fatal", msg: err.message });
			process.exit(2);
		}
		throw err;
	}
	if (config.runtime === "runc") {
		logLine({
			level: "warn",
			msg: "SANDBOX_RUNTIME=runc: sandboxes share the host kernel with no user-space kernel in between. Development and tests only; never for real users.",
		});
	}
	if (config.warmPoolSize > 0) {
		logLine({
			level: "warn",
			msg: "SANDBOX_WARM_POOL_SIZE is reserved: the warm pool arrives with step 2, it is ignored now",
		});
	}
	const docker = new DockerClient(config.docker);
	const audit = new FileAudit(config.auditLog);
	const leases = new LeaseManager({ config, docker, audit, requireSweep: true });

	const machines = new MachineManager({ config, docker, audit });
	// Hosted machines outlive the manager: read them back from Docker's labels, never remove them.
	void (async () => {
		for (let attempt = 1; attempt <= 30 && !machines.ready; attempt++) {
			try {
				const n = await machines.adopt();
				logLine({ level: "info", msg: "hosted machines adopted", count: n });
			} catch (err) {
				if (attempt === 30) {
					logLine({ level: "error", msg: "adopting hosted machines failed", error: String(err) });
				} else {
					await new Promise((r) => setTimeout(r, 2000));
				}
			}
		}
	})();
	if (config.machinesEnabled) {
		void machines.runscRegistered().then((ok) =>
			logLine(
				ok
					? { level: "info", msg: "hosted machines on: runsc is registered" }
					: {
							level: "error",
							msg: "SANDBOX_MACHINES_ENABLED=true but runsc is not registered with Docker: hosted machines refuse to start (they never fall back to runc)",
						}
			)
		);
	}

	// A previous run's containers are not ours to keep: their leases are gone. The socket proxy may
	// still be starting, so ask a few times before giving up.
	for (let attempt = 1; attempt <= 10; attempt++) {
		try {
			const n = await leases.sweepOrphans();
			logLine({ level: "info", msg: "orphan sweep", removed: n });
			break;
		} catch (err) {
			if (attempt === 10) {
				logLine({
					level: "error",
					msg: "orphan sweep failed (is the socket proxy up?)",
					error: String(err),
				});
			} else {
				await new Promise((r) => setTimeout(r, 2000));
			}
		}
	}

	const reaper = setInterval(
		() => void leases.reap().catch(() => {}),
		config.reapIntervalSeconds * 1000
	);
	reaper.unref();
	const machineReaper = setInterval(
		() => void machines.reap().catch(() => {}),
		config.machines.probeSeconds * 1000
	);
	machineReaper.unref();
	// A machine that has just enrolled is replaced by a container without the code at once, not at the
	// next idle pass: this tick only looks at machines that still carry one.
	const machineSettler = setInterval(() => void machines.settleAll().catch(() => {}), 3000);
	machineSettler.unref();
	const server = createApi(config, leases, machines);
	server.listen(config.port, config.host, () =>
		logLine({
			level: "info",
			msg: "sandbox manager listening",
			host: config.host,
			port: config.port,
			runtime: config.runtime,
			instance: config.instance,
		})
	);
	const stop = () => {
		clearInterval(reaper);
		clearInterval(machineReaper);
		clearInterval(machineSettler);
		server.close();
		void leases.shutdown().finally(() => process.exit(0));
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}

void main();
