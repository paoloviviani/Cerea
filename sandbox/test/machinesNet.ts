/**
 * A real machines network for the integration tests: the kit's own kit/sandbox/compose.yaml brings up
 * the egress proxy (so the network is exactly the one an operator gets), a plain web server stands for
 * a host on the allow-list, and `machine()` runs a container on the machines network the way the
 * manager does (no pinned address, nothing else attached). Compose project, network and containers are
 * named after the process and removed afterwards.
 */
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
/** The kit's compose file; SANDBOX_TEST_COMPOSE points at another (to see the test fail on an older one). */
export const COMPOSE_FILE =
	process.env.SANDBOX_TEST_COMPOSE ?? path.resolve(here, "../../kit/sandbox/compose.yaml");

export function docker(args: string[], input?: string): { code: number; out: string } {
	const r = spawnSync("docker", args, { encoding: "utf8", input, timeout: 180_000 });
	return { code: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

export interface MachinesNet {
	project: string;
	network: string;
	subnet: string;
	egressIp: string;
	/** The names the allow-list knows the stand-ins by: a web server, and a listener that sends an SSH banner. */
	web: { name: string; port: number };
	ssh: { name: string; port: number };
	/** Runs `sh -c script` in a throw-away container on the machines network. */
	machine(
		script: string,
		opts?: { image?: string; env?: string[]; entrypoint?: string; home?: boolean }
	): { code: number; out: string };
	down(): void;
}

export function bringUp(opts: { allow?: string; tag: string; image?: string }): MachinesNet {
	const project = `c236-${opts.tag}-${process.pid}`;
	const subnet = process.env.SANDBOX_TEST_MACHINES_SUBNET ?? "172.31.250.0/24";
	const egressIp = subnet.replace(/\.0\/24$/, ".2");
	const web = { name: "probe-web", port: 8080 };
	const ssh = { name: "probe-ssh", port: 2222 };
	const env = {
		...process.env,
		COMPOSE_PROJECT_NAME: project,
		SANDBOX_IMAGE: process.env.SANDBOX_IMAGE ?? "cerea-sandbox:ci",
		SANDBOX_PULL_POLICY: "never",
		SANDBOX_MACHINES_SUBNET: subnet,
		SANDBOX_EGRESS_IP: egressIp,
		// the stand-ins are private addresses, so they go on the always list (an operator's list refuses those)
		SANDBOX_EGRESS_ALWAYS: `${web.name}:${web.port},${ssh.name}:${ssh.port}`,
		SANDBOX_EGRESS_ALLOW: opts.allow ?? "",
	};
	execFileSync("docker", ["compose", "-f", COMPOSE_FILE, "up", "-d", "--wait", "sandbox-egress"], {
		env,
		stdio: "pipe",
		timeout: 180_000,
	});
	const network = `${project}_sandbox-machines`;
	const r = docker([
		"run",
		"-d",
		"--name",
		`${project}-web`,
		"--network",
		`${project}_default`,
		"--network-alias",
		web.name,
		"busybox",
		"sh",
		"-c",
		`mkdir /www && echo hello-from-the-allowed-host > /www/index.html && exec httpd -f -p ${web.port} -h /www`,
	]);
	if (r.code !== 0) throw new Error(`the stand-in web server did not start: ${r.out}`);
	const s = docker([
		"run",
		"-d",
		"--name",
		`${project}-ssh`,
		"--network",
		`${project}_default`,
		"--network-alias",
		ssh.name,
		"busybox",
		"sh",
		"-c",
		`while true; do echo "SSH-2.0-cerea-probe" | nc -l -p ${ssh.port}; done`,
	]);
	if (s.code !== 0) throw new Error(`the stand-in ssh listener did not start: ${s.out}`);
	const runtime = process.env.SANDBOX_RUNTIME || "runsc";
	return {
		project,
		network,
		subnet,
		egressIp,
		web,
		ssh,
		machine(script, o = {}) {
			return docker([
				"run",
				"--rm",
				"--runtime",
				runtime,
				"--network",
				network,
				// a read-only root and a home of its own, like a hosted machine (the manager's spec)
				...(o.home
					? [
							"--read-only",
							"--user",
							"1000:1000",
							"--tmpfs",
							"/tmp",
							"--tmpfs",
							"/home/galopin:rw,uid=1000,gid=1000,mode=0755",
							"-e",
							"HOME=/home/galopin",
						]
					: []),
				...(o.env ?? []).flatMap((e) => ["-e", e]),
				"--entrypoint",
				o.entrypoint ?? "sh",
				o.image ?? "busybox",
				"-c",
				script,
			]);
		},
		down() {
			docker(["rm", "-f", `${project}-web`, `${project}-ssh`]);
			spawnSync("docker", ["compose", "-f", COMPOSE_FILE, "down", "-v", "--remove-orphans"], {
				env,
				stdio: "ignore",
				timeout: 120_000,
			});
		},
	};
}
