/**
 * C236: a cloud environment must not reach the host it runs on. Against a real Docker daemon (and the
 * real runtime, SANDBOX_RUNTIME, runsc unless set): brings the egress proxy up from the kit's own
 * kit/sandbox/compose.yaml, then runs a container on the machines network as the manager does.
 * Off unless SANDBOX_INTEGRATION=1. Needs the egress image (SANDBOX_IMAGE, default cerea-sandbox:ci) and busybox.
 */
import assert from "node:assert/strict";
import net, { type AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { bringUp, docker, type MachinesNet } from "./machinesNet.ts";

const enabled = process.env.SANDBOX_INTEGRATION === "1";

describe("the machines network keeps a machine off the host", { skip: !enabled }, () => {
	let n: MachinesNet;
	let host: net.Server;
	let hostPort = 0;
	let bridgeGateway = "";
	let formerGateway = "";

	before(async () => {
		n = bringUp({ tag: "net" });
		formerGateway = n.subnet.replace(/\.0\/24$/, ".1");
		// a service on the host, listening on every interface (an sshd or a database would be)
		host = net.createServer((c) => c.end("host-service\n"));
		await new Promise<void>((r) => host.listen(0, "0.0.0.0", r));
		hostPort = (host.address() as AddressInfo).port;
		bridgeGateway = execFileSync(
			"docker",
			["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"],
			{ encoding: "utf8" }
		).trim();
	});
	after(() => {
		host?.close();
		n?.down();
	});

	it("the network was created isolated, and its bridge has no IPv4 address on the host", () => {
		const info = JSON.parse(
			execFileSync("docker", ["network", "inspect", n.network, "--format", "{{json .}}"], {
				encoding: "utf8",
			})
		);
		assert.equal(info.Internal, true);
		assert.equal(info.Options["com.docker.network.bridge.gateway_mode_ipv4"], "isolated");
		const bridge = info.Options["com.docker.network.bridge.name"] ?? `br-${info.Id.slice(0, 12)}`;
		const addrs = docker([
			"run",
			"--rm",
			"--net",
			"host",
			"busybox",
			"ip",
			"-4",
			"-o",
			"addr",
			"show",
			"dev",
			bridge,
		]);
		assert.equal(addrs.out.trim(), "", `the host holds an address on ${bridge}: ${addrs.out}`);
	});

	it("a machine has no default route and cannot connect to the host, on the old gateway address or docker0", (t) => {
		// The control: from the default bridge a service of the host IS reachable, so this test can fail.
		// The host's firewall may drop the test's own listener (INPUT policy), so every port the host
		// listens on for all interfaces is tried, the test's own first.
		const listening = execFileSync("ss", ["-ltnH"], { encoding: "utf8" })
			.split("\n")
			.map((l) => /^\S+\s+\S+\s+\S+\s+(?:0\.0\.0\.0|\*|\[::\]):(\d+)\s/.exec(l)?.[1])
			.filter((p): p is string => !!p);
		const ports = [...new Set([String(hostPort), ...listening])].slice(0, 40);
		const control = docker([
			"run",
			"--rm",
			"busybox",
			"sh",
			"-c",
			`for p in ${ports.join(" ")}; do nc -z -w 2 ${bridgeGateway} $p && echo open:$p && break; done; true`,
		]);
		const open = /open:(\d+)/.exec(control.out)?.[1];
		const reachable = open ?? "22";
		const probe = n.machine(
			[
				"ip route | grep -c '^default' || true",
				`nc -z -w 3 ${formerGateway} ${reachable}; echo former-gateway-rc=$?`,
				`nc -z -w 3 ${bridgeGateway} ${reachable}; echo docker0-rc=$?`,
				`nc -z -w 3 ${formerGateway} 22; echo ssh-rc=$?`,
				"ip -4 -o addr show eth0",
			].join("; ")
		);
		assert.equal(probe.code, 0, probe.out);
		const lines = probe.out.trim().split("\n");
		assert.equal(lines[0], "0", `a default route exists: ${probe.out}`);
		// the machine got an address inside the subnet and nothing else: no gateway is configured
		assert.match(probe.out, new RegExp(`inet ${n.subnet.replace(/\.0\/24$/, "")}\\.\\d+/24`));
		for (const key of ["former-gateway-rc", "docker0-rc", "ssh-rc"]) {
			const m = new RegExp(`${key}=(\\d+)`).exec(probe.out);
			assert.ok(m && m[1] !== "0", `${key} connected: ${probe.out}`);
		}
		if (!open) {
			t.diagnostic(
				"the control reached no listening port of this host from the default bridge (a firewall), so the refusals above are not shown to differ from a baseline"
			);
		}
	});

	it("the proxy keeps working: an allowed host is tunnelled, an unlisted one is refused with a reason", () => {
		const connect = (target: string) =>
			n.machine(`printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n' | nc -w 5 ${n.egressIp} 3128`);
		const ok = connect(`${n.web.name}:${n.web.port}`);
		assert.match(ok.out, /^HTTP\/1\.1 200/, ok.out);
		const no = connect("unlisted.example.org:443");
		assert.match(no.out, /^HTTP\/1\.1 403 Forbidden/, no.out);
		assert.match(no.out, /egress proxy: not on the allow-list/, no.out);
		const web = n.machine(
			`wget -q -O - -Y on http://${n.web.name}:${n.web.port}/ 2>&1 || echo wget-failed`,
			{ env: [`http_proxy=http://${n.egressIp}:3128`] }
		);
		assert.match(web.out, /hello-from-the-allowed-host/, web.out);
	});
});
