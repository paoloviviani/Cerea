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
 * Ranges (operator list only): `203.0.113.0/25`, `203.0.113.0/25:5432`, `[2001:db8:1::]/48` and
 * `[2001:db8:1::]/48:443`. A range is matched on the RESOLVED address, so an IP literal and a name that
 * resolves into the range both pass. A range must be public throughout (it may not overlap a private,
 * loopback, link-local, CGNAT, metadata, multicast or documentation block), must not be wider than
 * /16 (IPv4) or /32 (IPv6), and must be written as its network address (no host bits set). The
 * always list takes exact entries only.
 *
 * Ports: an entry without a port allows 443 and 80. An entry with a port allows that port only.
 */
export interface Range {
	family: 4 | 6;
	/** The network address as an integer. */
	base: bigint;
	prefix: number;
}

export interface Entry {
	pattern: string;
	port: number | null;
	wildcard: boolean;
	/** Set for a CIDR entry: `pattern` is then its text and names are never matched against it. */
	range?: Range;
}

export interface ParseOptions {
	/** CIDR ranges are allowed (the operator list). The always list takes exact entries only. */
	ranges?: boolean;
	/** Test seam: accept a range that overlaps a private block or is over-wide. Never set outside tests. */
	unsafeAnyRange?: boolean;
}

export type Origin = "always" | "operator";

export interface Decision {
	allow: boolean;
	origin?: Origin;
	reason?: string;
	/** Not on a name list, but a range entry covers this port: resolve and check the address. */
	viaRange?: boolean;
}

const MIN_PREFIX = { 4: 16, 6: 32 } as const;

/** Parse an IPv4 or IPv6 address (no brackets) into its family and integer value. IPv4-mapped IPv6 becomes IPv4. */
export function addressToInt(addr: string): { family: 4 | 6; value: bigint } | null {
	const v = net.isIP(addr);
	if (v === 4) {
		return {
			family: 4,
			value: addr.split(".").reduce((acc, o) => (acc << 8n) | BigInt(o), 0n),
		};
	}
	if (v !== 6) return null;
	let text = addr.toLowerCase().split("%")[0];
	// an embedded dotted quad takes the last 32 bits
	const quad = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
	if (quad) {
		const n = addressToInt(quad[2])?.value ?? 0n;
		text = `${quad[1]}${((n >> 16n) & 0xffffn).toString(16)}:${(n & 0xffffn).toString(16)}`;
	}
	const [head, tail] = text.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups =
		tail === undefined
			? left
			: [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
	const value = groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n);
	if (value >> 32n === 0xffffn) return { family: 4, value: value & 0xffffffffn }; // ::ffff:a.b.c.d
	return { family: 6, value };
}

function intToText(family: 4 | 6, value: bigint): string {
	if (family === 4) return [24n, 16n, 8n, 0n].map((sh) => String((value >> sh) & 0xffn)).join(".");
	const g = Array.from({ length: 8 }, (_, i) => Number((value >> BigInt((7 - i) * 16)) & 0xffffn));
	let best = { at: -1, len: 0 };
	for (let i = 0; i < 8;) {
		if (g[i] !== 0) {
			i++;
			continue;
		}
		let j = i;
		while (j < 8 && g[j] === 0) j++;
		if (j - i > best.len) best = { at: i, len: j - i };
		i = j;
	}
	const hex = (a: number[]) => a.map((x) => x.toString(16)).join(":");
	if (best.len < 2) return hex(g);
	return `${hex(g.slice(0, best.at))}::${hex(g.slice(best.at + best.len))}`;
}

function rangeText(r: Range): string {
	const t = intToText(r.family, r.base);
	return r.family === 6 ? `[${t}]/${r.prefix}` : `${t}/${r.prefix}`;
}

function inRange(r: Range, family: 4 | 6, value: bigint): boolean {
	if (r.family !== family) return false;
	const bits = BigInt(family === 4 ? 32 : 128) - BigInt(r.prefix);
	return value >> bits === r.base >> bits;
}

function block(text: string): Range {
	// ::ffff:0:0/96 must stay an IPv6 block (addressToInt would read it as IPv4), so build it by hand
	if (text === "::ffff:0:0/96") return { family: 6, base: 0xffffn << 32n, prefix: 96 };
	const [a, p] = text.split("/");
	const parsed = addressToInt(a);
	if (!parsed) throw new Error(`bad built-in block ${text}`);
	return { family: parsed.family, base: parsed.value, prefix: Number(p) };
}

/** Blocks an operator range may not overlap. IPv6 ranges must also sit inside 2000::/3 (global unicast). */
const NON_PUBLIC: Range[] = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16", // link-local, and the cloud metadata address
	"172.16.0.0/12",
	"192.0.0.0/16", // IETF protocol assignments and documentation (192.0.2.0/24)
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24", // documentation
	"203.0.113.0/24", // documentation
	"224.0.0.0/3", // multicast and reserved
	"::/128",
	"::1/128",
	"::ffff:0:0/96", // IPv4-mapped: write the IPv4 range instead
	"64:ff9b::/96",
	"64:ff9b:1::/48",
	"100::/64",
	"2001::/32", // Teredo
	"2001:db8::/32", // documentation
	"2002::/16", // 6to4
	"3fff::/20", // documentation
	"fc00::/7",
	"fe80::/10",
	"fec0::/10",
	"ff00::/8",
].map(block);
const GLOBAL_UNICAST_V6 = block("2000::/3");

function overlaps(a: Range, b: Range): boolean {
	return a.family === b.family && (inRange(a, b.family, b.base) || inRange(b, a.family, a.base));
}

/** Why a range may not be listed by an operator, or null. */
export function rangeProblem(r: Range): string | null {
	if (r.prefix < MIN_PREFIX[r.family])
		return `too wide (the shortest prefix allowed is /${MIN_PREFIX[r.family]} for IPv${r.family})`;
	if (r.family === 6 && !inRange(GLOBAL_UNICAST_V6, 6, r.base))
		return "not inside the public IPv6 range 2000::/3";
	if (NON_PUBLIC.some((b) => overlaps(r, b)))
		return "overlaps a private, loopback, link-local, CGNAT, metadata, multicast or documentation block";
	return null;
}

function parseRange(raw: string, text: string, opts: ParseOptions): Entry {
	const m =
		/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,3})(?::(\d{1,5}))?$/.exec(text) ??
		/^\[([0-9a-f:.]+)\]\/(\d{1,3})(?::(\d{1,5}))?$/.exec(text);
	const addr = m ? addressToInt(m[1]) : null;
	if (!m || !addr)
		throw new Error(
			`egress entry ${JSON.stringify(raw)} is not a range like 203.0.113.0/25, 203.0.113.0/25:5432 or [2001:db8:1::]/48`
		);
	const prefix = Number(m[2]);
	const port = m[3] === undefined ? null : Number(m[3]);
	if (port !== null && (port < 1 || port > 65535)) throw new Error(`egress entry ${raw}: bad port`);
	// an IPv6 range written with an embedded IPv4 form is an IPv4 one: refuse the ambiguity
	if (text.startsWith("[") && addr.family === 4)
		throw new Error(`egress entry ${raw}: write an IPv4 range without brackets`);
	if (prefix > (addr.family === 4 ? 32 : 128))
		throw new Error(`egress entry ${raw}: /${prefix} is not a prefix length for IPv${addr.family}`);
	const bits = BigInt(addr.family === 4 ? 32 : 128) - BigInt(prefix);
	const network = (addr.value >> bits) << bits;
	if (network !== addr.value)
		throw new Error(
			`egress entry ${raw}: host bits are set, the network address is ${rangeText({ family: addr.family, base: network, prefix })}`
		);
	const range: Range = { family: addr.family, base: network, prefix };
	if (!opts.unsafeAnyRange) {
		const problem = rangeProblem(range);
		if (problem) throw new Error(`egress entry ${raw}: ${problem}`);
	}
	return { pattern: text, port, wildcard: false, range };
}

export function parseEntries(list: string | undefined, opts: ParseOptions = {}): Entry[] {
	const out: Entry[] = [];
	for (const raw of (list ?? "").split(/[\s,]+/)) {
		const text = raw.trim().toLowerCase();
		if (!text) continue;
		if (text.includes("/")) {
			if (!opts.ranges)
				throw new Error(
					`egress entry ${JSON.stringify(raw)}: ranges are for SANDBOX_EGRESS_ALLOW only, this list takes host:port`
				);
			out.push(parseRange(raw, text, opts));
			continue;
		}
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
	if (e.range) return false; // a range matches the resolved address, not the name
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
/** Is this resolved address inside a range entry that allows this port? */
export function matchRanges(entries: Entry[], address: string, port: number): boolean {
	const a = addressToInt(address.replace(/^\[|\]$/g, ""));
	if (!a) return false;
	return entries.some(
		(e) => e.range && portMatches(e, port) && inRange(e.range, a.family, a.value)
	);
}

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

	/**
	 * Names only (before DNS): is this host and port on a list at all? A destination no name entry
	 * covers is not final when a range entry could cover its port: `viaRange` asks the caller to
	 * resolve it and call byAddress.
	 */
	byName(host: string, port: number): Decision {
		if (matchEntries(this.always, host, port)) return { allow: true, origin: "always" };
		if (matchEntries(this.operator, host, port)) return { allow: true, origin: "operator" };
		const viaRange = this.operator.some((e) => e.range && portMatches(e, port));
		return { allow: false, reason: "not on the allow-list", ...(viaRange ? { viaRange } : {}) };
	}

	/**
	 * After DNS (or for an IP literal): an operator-listed name may not resolve to a private address,
	 * and a destination no name covers passes only when the address is inside an operator range.
	 */
	byAddress(decision: Decision, address: string, port?: number): Decision {
		if (!decision.allow) {
			if (decision.viaRange && port !== undefined && matchRanges(this.operator, address, port))
				return { allow: true, origin: "operator" };
			return { allow: false, reason: decision.reason };
		}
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
