import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activePullTab,
  blurPullTabs,
  closePullTab,
  emptyPullTabs,
  openPullTab,
  pullTabLabel,
  selectPullTab,
  titlePullTab,
} from "../pull-tabs.ts";

describe("pull tabs", () => {
  it("opens a pull request as the focused tab", () => {
    const next = openPullTab(emptyPullTabs(), "Twan", "coatcheck", 148);
    assert.equal(next.focused, true);
    assert.equal(next.activeId, "Twan/coatcheck#148");
    assert.equal(pullTabLabel(next.tabs[0]!), "#148");
  });

  it("focuses the same pull request instead of opening a second tab", () => {
    const opened = openPullTab(emptyPullTabs(), "Twan", "coatcheck", 148);
    const again = openPullTab(blurPullTabs(opened), "Twan", "coatcheck", 148);
    assert.equal(again.tabs.length, 1);
    assert.equal(again.focused, true);
    assert.equal(openPullTab(again, "Twan", "coatcheck", 148), again);
  });

  it("keeps the tab when you leave it, and selects it again", () => {
    const opened = openPullTab(emptyPullTabs(), "Twan", "coatcheck", 148);
    const left = blurPullTabs(opened);
    assert.equal(left.focused, false);
    assert.equal(left.tabs.length, 1);
    assert.equal(blurPullTabs(left), left);
    const back = selectPullTab(left, "Twan/coatcheck#148");
    assert.equal(back.focused, true);
    assert.equal(activePullTab(back)?.number, 148);
  });

  it("names the tab from the pull request title", () => {
    const opened = openPullTab(emptyPullTabs(), "Twan", "coatcheck", 148);
    const named = titlePullTab(opened, "Twan/coatcheck#148", "Use the real client IP");
    assert.equal(pullTabLabel(named.tabs[0]!), "Use the real client IP");
    assert.equal(titlePullTab(named, "Twan/coatcheck#148", "Use the real client IP"), named);
  });

  it("closes one tab and stays on a neighbor", () => {
    let state = openPullTab(emptyPullTabs(), "Twan", "coatcheck", 1);
    state = openPullTab(state, "Twan", "coatcheck", 2);
    const closed = closePullTab(state, "Twan/coatcheck#2");
    assert.equal(closed.tabs.length, 1);
    assert.equal(closed.activeId, "Twan/coatcheck#1");
    assert.equal(closed.focused, true);
    assert.deepEqual(closePullTab(closed, "Twan/coatcheck#1"), emptyPullTabs());
  });

  it("ignores a pull request with no number", () => {
    const state = emptyPullTabs();
    assert.equal(openPullTab(state, "Twan", "coatcheck", 0), state);
  });
});
