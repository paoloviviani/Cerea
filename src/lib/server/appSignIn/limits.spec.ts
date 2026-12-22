import { afterEach, describe, expect, it } from "vitest";
import { addressAllowed, clientAddress, limitKey, resetAppSignInLimits } from "./limits.ts";

afterEach(resetAppSignInLimits);

describe("what an address is counted as", () => {
	it.each([
		["192.0.2.7", "192.0.2.7"],
		["::ffff:192.0.2.7", "192.0.2.7"],
		["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
		["2001:0DB8:0001:0002::1", "2001:db8:1:2::/64"],
		["2001:db8::1", "2001:db8:0:0::/64"],
		["fe80::1%eth0", "fe80:0:0:0::/64"],
		["::1", "0:0:0:0::/64"],
		["64:ff9b::192.0.2.7", "64:ff9b:0:0::/64"],
		["unknown", "unknown"],
	])("%s as %s", (address, key) => {
		expect(limitKey(address)).toBe(key);
	});

	it("shares one limit across a /64 and not beyond it", () => {
		const ask = (address: string) =>
			addressAllowed("revoke", clientAddress({ getClientAddress: () => address }));
		for (let i = 0; i < 60; i++) expect(ask(`2001:db8:1:2::${i + 1}`)).toBe(true);
		expect(ask("2001:db8:1:2:ffff::1")).toBe(false);
		expect(ask("2001:db8:1:3::1")).toBe(true);
	});
});
