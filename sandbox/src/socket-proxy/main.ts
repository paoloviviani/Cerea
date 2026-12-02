import { createProxy } from "./server.ts";
import { isSliceName } from "../shared/slice.ts";
import { logLine } from "../shared/http.ts";

const instance = (process.env.SANDBOX_INSTANCE || "cerea").trim();
const runtime = (process.env.SANDBOX_RUNTIME || "runsc").trim();
const allowRunc = (process.env.SANDBOX_ALLOW_RUNC ?? "").trim().toLowerCase() === "true";
const images = (process.env.SANDBOX_ALLOWED_IMAGES ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
if (images.length === 0) {
	logLine({
		level: "fatal",
		msg: "SANDBOX_ALLOWED_IMAGES is empty: the proxy would refuse every sandbox",
	});
	process.exit(2);
}
const cgroupParent = (process.env.SANDBOX_CGROUP_PARENT ?? "").trim() || undefined;
if (cgroupParent !== undefined && !isSliceName(cgroupParent)) {
	logLine({
		level: "fatal",
		msg: "SANDBOX_CGROUP_PARENT is not a systemd slice name (such as cerea-sandbox.slice)",
	});
	process.exit(2);
}
const maxCpus = Number(process.env.SANDBOX_EXEC_MAX_CPUS || 2);
if (!(maxCpus > 0)) {
	logLine({ level: "fatal", msg: "SANDBOX_EXEC_MAX_CPUS must be a positive number" });
	process.exit(2);
}
const maxMemoryMb = Number(process.env.SANDBOX_EXEC_MAX_MEMORY_MB || 2048);
const maxPids = Number(process.env.SANDBOX_EXEC_MAX_PIDS || 1024);
if (!(maxMemoryMb > 0) || !(maxPids > 0)) {
	logLine({
		level: "fatal",
		msg: "SANDBOX_EXEC_MAX_MEMORY_MB and SANDBOX_EXEC_MAX_PIDS must be positive numbers",
	});
	process.exit(2);
}
// Class P (hosted machines): the proxy allows them only when the operator turned them on, for
// the one machine image, on the one internal network, within the machine ceilings. There is no
// runtime setting for them: the policy compares against the literal runsc.
const machinesOn = (process.env.SANDBOX_MACHINES_ENABLED ?? "").trim().toLowerCase() === "true";
const machineImage = (process.env.SANDBOX_MACHINE_IMAGE ?? "").trim();
const machineNetwork = (
	process.env.SANDBOX_MACHINES_NETWORK ?? `${instance}_sandbox-machines`
).trim();
const machineEgressProxy = (
	process.env.SANDBOX_EGRESS_PROXY_URL ?? "http://sandbox-egress:3128"
).trim();
if (machinesOn && !machineImage) {
	logLine({
		level: "fatal",
		msg: "SANDBOX_MACHINES_ENABLED=true but SANDBOX_MACHINE_IMAGE is empty: the proxy would refuse every machine",
	});
	process.exit(2);
}
const machinePolicy = machinesOn
	? {
			machineImages: [machineImage],
			machineNetwork,
			machineEgressProxy,
			machineMax: {
				memoryMb: Number(process.env.SANDBOX_MACHINE_MEMORY_MB || 4096),
				cpus: Number(process.env.SANDBOX_MACHINE_CPUS || 2),
				pids: Number(process.env.SANDBOX_MACHINE_PIDS || 1024),
				shmMb: Number(process.env.SANDBOX_MACHINE_SHM_MB || 512),
			},
		}
	: {};
const runtimes = runtime === "runc" && allowRunc ? ["runc"] : ["runsc"];
const port = Number(process.env.SANDBOX_PROXY_PORT || 2375);
const socketPath = process.env.SANDBOX_DOCKER_SOCKET || "/var/run/docker.sock";

createProxy(
	{ socketPath },
	{ instance, runtimes, images, cgroupParent, maxCpus, maxMemoryMb, maxPids, ...machinePolicy }
).listen(port, "0.0.0.0", () =>
	logLine({
		level: "info",
		msg: "sandbox socket proxy listening",
		port,
		instance,
		runtimes,
		images: images.length,
		cgroupParent: cgroupParent ?? null,
		machines: machinesOn,
	})
);
