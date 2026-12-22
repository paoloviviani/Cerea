import assert from "node:assert/strict";
import { test } from "node:test";
import { TabGroup } from "../../sw/group.js";
import { fakeChrome } from "./fake-chrome.js";

test("a new group starts from a new blank tab, never one the user has open", async () => {
	const api = fakeChrome();
	const own = await api.tabs.create({ url: "https://mail.example.org/", windowId: 3 });
	const group = new TabGroup(api);
	const id = await group.ensure(3);
	const [tab, ...others] = await group.tabs();
	assert.equal(others.length, 0);
	assert.equal(tab.url, "about:blank");
	assert.equal(tab.windowId, 3);
	assert.equal(tab.active, false);
	assert.notEqual(tab.id, own.id);
	assert.deepEqual(api.state.groups.get(id), { id, windowId: 3, title: "Cerea", color: "blue" });
});

test("one group at a time: reused in its window, used where it is from another", async () => {
	const api = fakeChrome();
	const group = new TabGroup(api);
	const [a, b, c] = await Promise.all([group.ensure(1), group.ensure(1), group.ensure(2)]);
	assert.equal(a, b);
	assert.equal(a, c);
	assert.equal(await group.ensure(2), a);
	assert.equal(api.state.groups.size, 1);
	assert.equal(await group.windowId(), 1);
});

test("after a restart the group is found by its stored id, never by its title", async () => {
	const api = fakeChrome();
	const first = await new TabGroup(api).ensure(1);
	assert.equal(await new TabGroup(api).id(), first);

	// A user's group that is also called Cerea is not adopted.
	const tab = await api.tabs.create({ url: "https://example.com/" });
	const theirs = await api.tabs.group({ tabIds: [tab.id] });
	await api.tabGroups.update(theirs, { title: "Cerea" });
	await api.storage.session.remove("group");
	const next = await new TabGroup(api).ensure(1);
	assert.notEqual(next, theirs);
});

test("a group that is gone is made again in the last used window, or a new window", async () => {
	const api = fakeChrome();
	const group = new TabGroup(api);
	const first = await group.ensure(1);
	api.state.groups.delete(first);
	assert.equal(await group.id(), -1);
	api.state.lastFocused = 4;
	await group.ensure();
	assert.equal(await group.windowId(), 4);

	api.state.groups.clear();
	api.state.lastFocused = null;
	await group.ensure();
	assert.equal((await group.tabs()).length, 1);
});

test("membership is read live", async () => {
	const api = fakeChrome();
	const group = new TabGroup(api);
	await group.ensure(1);
	const [tab] = await group.tabs();
	assert.ok(await group.member(tab.id));
	await api.tabs.ungroup(tab.id);
	assert.equal(await group.member(tab.id), null);
	assert.equal(await group.member(999), null);
	const other = await api.tabs.create({ url: "about:blank" });
	await group.exclude(other.id);
	assert.equal(api.state.tabs.get(other.id).groupId, -1);
});
