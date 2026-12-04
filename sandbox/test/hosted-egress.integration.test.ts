/**
 * C238: reaching services from a cloud environment. The hosted image (SANDBOX_HOSTED_IMAGE, built from
 * agent/Dockerfile.hosted) on a real machines network next to the real egress proxy: ssh and git over ssh
 * go through the proxy by themselves, a host the allow-list does not name is refused with the proxy's
 * reason, proxychains covers a plain TCP tool, and the proxy variables are there for every kind of shell.
 * Off unless SANDBOX_INTEGRATION=1 and SANDBOX_HOSTED_IMAGE is set (the image carries Chromium: CI builds
 * it in images.yml, not in the sandbox job). The allowed hosts are stand-ins on the always list, because
 * an operator's list refuses private addresses.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { bringUp, type MachinesNet } from "./machinesNet.ts";

const image = process.env.SANDBOX_HOSTED_IMAGE;
const enabled = process.env.SANDBOX_INTEGRATION === "1" && !!image;

describe(
	"a cloud environment reaches the hosts it is allowed, through the proxy",
	{ skip: !enabled },
	() => {
		let n: MachinesNet;
		let proxyEnv: string[];
		const run = (script: string, entrypoint = "bash") =>
			n.machine(script, { image, entrypoint, env: proxyEnv, home: true });

		before(() => {
			n = bringUp({ tag: "hosted" });
			const url = `http://${n.egressIp}:3128`;
			// what the manager sets (sandbox/src/manager/spec.ts)
			proxyEnv = [
				`HTTP_PROXY=${url}`,
				`HTTPS_PROXY=${url}`,
				`http_proxy=${url}`,
				`https_proxy=${url}`,
				`ALL_PROXY=${url}`,
				`all_proxy=${url}`,
				"NO_PROXY=",
				"no_proxy=",
				"NODE_USE_ENV_PROXY=1",
			];
		});
		after(() => n?.down());

		it("every kind of shell has the proxy variables", () => {
			const names = [
				"HTTP_PROXY",
				"HTTPS_PROXY",
				"http_proxy",
				"https_proxy",
				"ALL_PROXY",
				"all_proxy",
				"NO_PROXY",
				"no_proxy",
				"NODE_USE_ENV_PROXY",
			];
			const check = names.map((v) => `echo ${v}=\${${v}-UNSET}`).join("; ");
			for (const [label, script] of [
				["bash -c", `bash -c '${check}'`],
				["bash -lc (a login shell)", `bash -lc '${check}'`],
				["sh -c", `sh -c '${check}'`],
				[
					"env -i is the only way to lose them",
					`env -i PATH=$PATH sh -c '${check}' | grep -c UNSET`,
				],
			] as const) {
				const r = run(script);
				if (label.startsWith("env -i")) {
					assert.equal(r.out.trim(), "9", `${label}: ${r.out}`);
					continue;
				}
				for (const v of names)
					assert.doesNotMatch(
						r.out,
						new RegExp(`^${v}=UNSET$`, "m"),
						`${label}: ${v} is not set\n${r.out}`
					);
				assert.match(
					r.out,
					new RegExp(`^HTTPS_PROXY=http://${n.egressIp.replace(/\./g, "\\.")}:3128$`, "m"),
					label
				);
			}
		});

		it("ssh -o BatchMode=yes reaches an allowed host:port through the proxy, with no configuration", () => {
			const r = run(
				`ssh -v -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10 -p ${n.ssh.port} git@${n.ssh.name} true 2>&1 | grep -E "Executing proxy command|Remote protocol version|kex_exchange|Connection closed|refused" | head`
			);
			// the stand-in sends a banner and hangs up: reaching it is what is shown
			assert.match(r.out, /Executing proxy command: exec cerea-ssh-proxy probe-ssh 2222/, r.out);
			assert.match(
				r.out,
				/Remote protocol version 2\.0, remote software version cerea-probe/,
				r.out
			);
		});

		it("git over ssh goes through it too", () => {
			const r = run(
				`GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10' git ls-remote ssh://git@${n.ssh.name}:${n.ssh.port}/repo.git 2>&1 | head -5`
			);
			assert.match(
				r.out,
				/cerea-probe|Connection closed|kex_exchange_identification|Could not read from remote/,
				r.out
			);
			assert.doesNotMatch(
				r.out,
				/Could not resolve hostname|Connection refused|egress proxy refused/,
				r.out
			);
		});

		it("a host the allow-list does not name is refused, and ssh says why", () => {
			const r = run(
				`ssh -o BatchMode=yes -o ConnectTimeout=10 -p 22 git@unlisted.example.org true 2>&1`
			);
			assert.match(
				r.out,
				/cerea-ssh-proxy: the egress proxy refused unlisted\.example\.org:22: HTTP\/1\.1 403 Forbidden/,
				r.out
			);
			assert.match(r.out, /egress proxy: not on the allow-list/, r.out);
			assert.match(r.out, /ask the administrator to add it/, r.out);
		});

		it("a port the allow-list does not name is refused, even on a listed host", () => {
			const r = run(`ssh -o BatchMode=yes -o ConnectTimeout=10 -p 22 git@${n.ssh.name} true 2>&1`);
			assert.match(r.out, /the egress proxy refused probe-ssh:22: HTTP\/1\.1 403 Forbidden/, r.out);
		});

		it("without a proxy ssh does not use the proxy command, and ~/.ssh/config can override it", () => {
			const none = n.machine(`ssh -G example.org 2>/dev/null | grep -ci '^proxycommand' || true`, {
				image,
				entrypoint: "bash",
				home: true,
			});
			assert.equal(none.out.trim().split("\n").pop(), "0", none.out);
			const own = run(
				`mkdir -p ~/.ssh && printf 'Host direct\\n  ProxyCommand none\\n' > ~/.ssh/config && { ssh -G direct 2>/dev/null | grep -ci '^proxycommand'; ssh -G other 2>/dev/null | grep -i '^proxycommand'; }`
			);
			assert.match(own.out, /^0$/m, own.out);
			assert.match(own.out, /proxycommand cerea-ssh-proxy %h %p/, own.out);
		});

		it("curl and git follow the variables, and a refused host says 403", () => {
			const ok = run(`curl -sS http://${n.web.name}:${n.web.port}/ 2>&1`);
			assert.match(ok.out, /hello-from-the-allowed-host/, ok.out);
			const no = run(`curl -sS -o /dev/null -w '%{http_code}' http://unlisted.example.org/ 2>&1`);
			assert.match(no.out, /403/, no.out);
			const tls = run(`curl -sS https://unlisted.example.org/ 2>&1`);
			assert.match(tls.out, /403/, tls.out);
			// git: the allowed stand-in answers 404 (there is no repository), the unlisted host is the proxy's 403
			const reached = run(`git ls-remote http://${n.web.name}:${n.web.port}/repo.git 2>&1`);
			assert.match(reached.out, /404|not found/i, reached.out);
			assert.doesNotMatch(reached.out, /403/, reached.out);
			const refused = run(`git ls-remote https://unlisted.example.org/repo.git 2>&1`);
			assert.match(refused.out, /403/, refused.out);
		});

		it("proxychains reaches an allowed host with a tool that ignores the variables", () => {
			// the entrypoint writes the config for this machine's proxy (then stops: not enrolled)
			const r = run(
				`galopin-hosted-entrypoint >/dev/null 2>&1 || true; head -1 ~/.proxychains/proxychains.conf; grep '^http ' ~/.proxychains/proxychains.conf; ` +
					`proxychains4 -q nc -w 5 ${n.ssh.name} ${n.ssh.port} </dev/null 2>&1 | head -2; ` +
					`proxychains4 -q nc -z -w 5 unlisted.example.org 22; echo refused-rc=$?`
			);
			assert.match(r.out, /Written by the galopin-hosted entrypoint/, r.out);
			assert.match(
				r.out,
				new RegExp(`^http ${n.egressIp.replace(/\./g, "\\.")} 3128$`, "m"),
				r.out
			);
			assert.match(r.out, /SSH-2\.0-cerea-probe/, r.out);
			assert.match(r.out, /refused-rc=[1-9]/, r.out);
		});
	}
);
