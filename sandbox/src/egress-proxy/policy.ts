import net from "node:net";

/**
 * The egress allow-list of class P (ADR 0130). Default deny: a destination is reachable only when
 * an entry names it.
 *
 * Entries are `host`, `host:port` or `*.suffix` (subdomains of suffix, not suffix itself), with an
 * optional `:port`. Two lists:
 * - **always**: Cerea's own address and the gateway, derived by the kit from the deployment's
 *   settings. May name a private address (the deployment is often on the same host or network).
 * - **operator**: package registries and git hosts the operator chose. Public addresses only: a
 *   host in this list that resolves to a private, loopback, link-local or metadata address is
 *   refused, so a DNS answer cannot turn a registry name into the host's internal network.
 *
 * Ports: an entry without a port allows 443 and 80. An entry with a port allows that port only.
 */
export interface Entry {
	pattern: string;
	port: number | null;
	wildcard: boolean;
}

export type Origin = "always" | "operator";

export interface Decision {
	allow: boolean;
	origin?: Origin;
	reason?: string;
}

export function parseEntries(list: string | undefined): Entry[] {
	const out: Entry[] = [];
	for (const raw of (list ?? "").split(/[\s,]+/)) {
		const text = raw.trim().toLowerCase();
		if (!text) continue;
		const m = /^(\*\.)?([a-z0-9]([a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/.exec(text);
		if (!m)
			throw new Error(`egress entry ${JSON.stringify(raw)} is not host, host:port or *.suffix`);
		const port = m[4] === undefined ? null : Number(m[4]);
		if (port !== null && (port < 1 || port > 65535))
			throw new Error(`egress entry ${raw}: bad port`);
		out.push({ pattern: m[2].replace(/^\[|\]$/g, ""), port, wildcard: m[1] !== undefined });
	}
	return out;
}

function hostMatches(e: Entry, host: string): boolean {
	return e.wildcard ? host.endsWith("." + e.pattern) : host === e.pattern;
}

function portMatches(e: Entry, port: number): boolean {
	return e.port === null ? port === 443 || port === 80 : e.port === port;
}

export function matchEntries(entries: Entry[], host: string, port: number): boolean {
	const h = host
		.toLowerCase()
		.replace(/\.$/, "")
		.replace(/^\[|\]$/g, "");
	return entries.some((e) => hostMatches(e, h) && portMatches(e, port));
}

/** Loopback, private, link-local, CGNAT, multicast, documentation, metadata and unspecified addresses. */
export function isPrivateAddress(addr: string): boolean {
	const v = net.isIP(addr);
	if (v === 4) {
		const [a, b] = addr.split(".").map(Number);
		return (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 192 && b === 0) ||
			(a === 198 && (b === 18 || b === 19)) ||
			a >= 224
		);
	}
	if (v === 6) {
		const x = addr.toLowerCase();
		if (x === "::" || x === "::1") return true;
		const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
		if (mapped) return isPrivateAddress(mapped[1]);
		return /^(fc|fd|fe[89ab]|ff|64:ff9b)/.test(x) || x.startsWith("2001:db8");
	}
	return true; // not an address: refuse
}

export class EgressPolicy {
	private always: Entry[];
	private operator: Entry[];
	constructor(always: Entry[], operator: Entry[]) {
		this.always = always;
		this.operator = operator;
	}

	/** Names only (before DNS): is this host and port on a list at all? */
	byName(host: string, port: number): Decision {
		if (matchEntries(this.always, host, port)) return { allow: true, origin: "always" };
		if (matchEntries(this.operator, host, port)) return { allow: true, origin: "operator" };
		return { allow: false, reason: "not on the allow-list" };
	}

	/** After DNS: an operator-listed name may not resolve to a private address. */
	byAddress(decision: Decision, address: string): Decision {
		if (!decision.allow) return decision;
		if (decision.origin === "operator" && isPrivateAddress(address)) {
			return { allow: false, reason: "resolves to a private address" };
		}
		return decision;
	}

	get sizes() {
		return { always: this.always.length, operator: this.operator.length };
	}
}

/**
 * The seam for credential injection at egress (ADR 0115, amended). Not built in phase 1: it
 * returns nothing for every destination, so no request is ever changed. A later phase returns
 * headers here for a destination bound to a credential, and the proxy adds them to a plain HTTP
 * request (an HTTPS tunnel needs interception, which is a separate decision).
 */
export function injectedHeaders(_host: string, _port: number): Record<string, string> | null {
	return null;
}
