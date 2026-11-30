import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OwnedTabs } from "../src/ownedTabs.ts";

const clock = () => {
	let t = 1_000;
	return { now: () => t, advance: (ms: number) => (t += ms) };
};

describe("OwnedTabs: what the task may take back after the user's hand-back", () => {
	it("re-adopts a tab the task owned, once, after an explicit hand-back", () => {
		const c = clock();
		const tabs = new OwnedTabs(c.now);
		tabs.own("A", "https://shop.example/cart");
		tabs.tookOver();
		tabs.handedBack(true);
		assert.deepEqual(tabs.claim("A"), { url: "https://shop.example/cart", seq: 0 });
		assert.equal(tabs.claim("A"), undefined, "a tab is claimed once");
		tabs.own("A", "https://shop.example/cart"); // the task owns it again, as a re-adopted tab
		assert.equal(tabs.claim("A"), undefined, "and not claimed twice in the same hand-back");
		tabs.tookOver(); // but it is the task's to get back after the next take-over
		tabs.handedBack(true);
		assert.ok(tabs.claim("A"));
	});

	it("does not re-adopt a tab the task never owned (the user's own tab)", () => {
		const tabs = new OwnedTabs(clock().now);
		tabs.own("A", "https://shop.example/");
		tabs.tookOver();
		tabs.handedBack(true);
		assert.equal(tabs.claim("USER-TAB"), undefined);
		assert.ok(tabs.claim("A"), "the task's own tab is still its own");
	});

	it("does not re-adopt after anything but an explicit hand-back (a timeout, a lost stream)", () => {
		const tabs = new OwnedTabs(clock().now);
		tabs.own("A", "https://shop.example/");
		tabs.tookOver();
		tabs.handedBack(false);
		assert.equal(tabs.claim("A"), undefined);
		// and it is gone for good: a later explicit hand-back does not bring it back
		tabs.handedBack(true);
		assert.equal(tabs.claim("A"), undefined);
	});

	it("does not re-adopt for another task: ending the task forgets its tabs", () => {
		const tabs = new OwnedTabs(clock().now);
		tabs.own("A", "https://shop.example/");
		tabs.tookOver();
		tabs.clear(); // end_task, the idle close, or a new client
		tabs.handedBack(true);
		assert.equal(tabs.claim("A"), undefined);
		tabs.own("B", "https://other.example/"); // a later task's tab is its own only
		assert.equal(tabs.claim("A"), undefined);
	});

	it("does not re-adopt once the window after the hand-back is over", () => {
		const c = clock();
		const tabs = new OwnedTabs(c.now, 15_000);
		tabs.own("A", "https://shop.example/");
		tabs.handedBack(true);
		c.advance(15_001);
		assert.equal(tabs.claim("A"), undefined);
	});

	it("does not re-adopt a tab the task let go, nor before any hand-back", () => {
		const tabs = new OwnedTabs(clock().now);
		tabs.own("A", "https://shop.example/");
		assert.equal(tabs.claim("A"), undefined, "no hand-back yet");
		tabs.handedBack(true);
		tabs.disown("A");
		assert.equal(tabs.claim("A"), undefined);
	});

	it("remembers the last address the task saw, so a move by the user can be reported", () => {
		const tabs = new OwnedTabs(clock().now);
		tabs.own("A", "https://shop.example/");
		tabs.moved("A", "https://shop.example/checkout");
		tabs.handedBack(true);
		assert.equal(tabs.claim("A")?.url, "https://shop.example/checkout");
	});
});
