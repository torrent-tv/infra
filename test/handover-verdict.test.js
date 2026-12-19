/**
 * @file `handoverVerdict` of `scripts/handover-verdict.mjs` names where the handover between the two
 * server slots stands (torrent-tv/meta#523, openspec change `one-server-slot-per-deployment`: AC-14).
 * With both slots at the pinned version, as after step 1 of the two-step way in the README, the
 * verdict must not depend on which slot answered `/healthz` first, that is, on the order of the Map.
 *
 * Pure function: no network, no files. The cases marked `todo` fail until task 1.8a is done; the
 * others pin the verdicts that stay as they are and pass today.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { handoverVerdict } from "../scripts/handover-verdict.mjs";

const SLOTS = ["server-a", "server-b"];
const VERSION = "2.0.0";
const OLDER = "1.9.0";

/** @param {Array<[string, string, string]>} rows - `[slot, version, state]`, in the order of the Map. */
const reportsOf = (rows) => new Map(rows.map(([slot, version, state]) => [slot, { version, state }]));

const verdictOf = (rows) => handoverVerdict(reportsOf(rows), SLOTS, VERSION).verdict;

// AC-14: both slots run `version`.

test("both slots run the version, one serves and one stands by: done, whichever slot is first", { todo: "AC-14" }, () => {
  for (const serving of SLOTS) {
    for (const order of [SLOTS, [...SLOTS].reverse()]) {
      const rows = order.map((slot) => [slot, VERSION, slot === serving ? "serving" : "standby"]);
      assert.equal(verdictOf(rows), "done", `${serving} serves, ${order[0]} first`);
    }
  }
});

// Passes today: the first report stands by, so is the verdict, whichever the order.
test("both slots run the version and both stand by: standby", () => {
  assert.equal(verdictOf([["server-a", VERSION, "standby"], ["server-b", VERSION, "standby"]]), "standby");
  assert.equal(verdictOf([["server-b", VERSION, "standby"], ["server-a", VERSION, "standby"]]), "standby");
});

test("both slots run the version, one serves and the other is starting: under-way", () => {
  assert.equal(verdictOf([["server-a", VERSION, "serving"], ["server-b", VERSION, "starting"]]), "under-way");
  assert.equal(verdictOf([["server-a", VERSION, "starting"], ["server-b", VERSION, "serving"]]), "under-way");
});

// Unchanged verdicts, one report per version.

test("the other slot runs an older version and the version serves: done, in both orders", () => {
  assert.equal(verdictOf([["server-a", VERSION, "serving"], ["server-b", OLDER, "standby"]]), "done");
  assert.equal(verdictOf([["server-b", OLDER, "standby"], ["server-a", VERSION, "serving"]]), "done");
});

test("the other slot runs an older version and the version stands by: standby", () => {
  assert.equal(verdictOf([["server-a", VERSION, "standby"], ["server-b", OLDER, "serving"]]), "standby");
});

test("a slot in the middle of a handover makes it under-way, whatever its state", () => {
  for (const state of ["starting", "taking-over", "handing-over", "draining"]) {
    assert.equal(verdictOf([["server-a", VERSION, "serving"], ["server-b", OLDER, state]]), "under-way", state);
    assert.equal(verdictOf([["server-a", VERSION, state], ["server-b", OLDER, "serving"]]), "under-way", state);
  }
});

test("both slots reported, the version is in a state that is neither serving nor standing by: under-way", () => {
  assert.equal(verdictOf([["server-a", VERSION, "unhealthy"], ["server-b", OLDER, "serving"]]), "under-way");
});

test("no slot runs the version: absent", () => {
  assert.equal(verdictOf([["server-a", OLDER, "serving"], ["server-b", OLDER, "standby"]]), "absent");
});

test("only one slot has reported and it serves the version: unseen", () => {
  assert.equal(verdictOf([["server-a", VERSION, "serving"]]), "unseen");
});

test("the text names each slot with its version and state, and `?` for a slot not heard", () => {
  const result = handoverVerdict(reportsOf([["server-a", VERSION, "serving"]]), SLOTS, VERSION);
  assert.equal(result.text, `server-a=${VERSION} serving, server-b=?`);
});
