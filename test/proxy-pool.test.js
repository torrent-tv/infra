/**
 * @file The pool answer of `scripts/proxy-pool.mjs`, which the deploy checks share
 * (torrent-tv/meta#522, openspec change `deploy-checks-excuse-a-proxy-that-stopped`: AC-11).
 * `readPool(site)` reads `/api/proxy-clients/health` once; `unexplained(before, pool)` names the proxies of
 * the before list that are not listed and have no own stop in `left`; `stoppedAlone(pool)` is true when no
 * proxy is listed and every proxy in `left` stopped itself. A pool is only ever made by `readPool`, from a
 * stub server on 127.0.0.1 that answers as the case says, so the cases do not depend on the shape of the
 * object. Infra has no test runner of its own; these cases use `node:test` on the Node of `.node-version`.
 * No torrent is involved and nothing leaves the loopback interface.
 *
 * The module is loaded once; while it does not exist (or lacks an export) each case fails on the missing
 * export instead of the file failing to load.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CASE_TIMEOUT_MS = 10_000;

const proxyPool = await import("../scripts/proxy-pool.mjs").catch((error) => {
  // silent-ok: only a module that is not written yet is tolerated here; each case below then fails on the missing export.
  if (error.code === "ERR_MODULE_NOT_FOUND" && error.message.includes("proxy-pool.mjs")) return {};
  throw error;
});

/** The export `name` of `scripts/proxy-pool.mjs`; a missing one fails the case that asks for it. */
function exported(name) {
  assert.equal(typeof proxyPool[name], "function", `scripts/proxy-pool.mjs exports ${name}`);
  return proxyPool[name];
}

/** A site on 127.0.0.1 whose pool endpoint answers `status` and `body`; `requests` collects what it was asked. */
async function serve(body, status = 200) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    site: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The pool `readPool` makes from an answer with these `clients` ids and this `left` (`undefined`: the field is absent). */
async function poolOf(ids, left) {
  const stub = await serve({ clients: ids.map((id) => ({ id })), left });
  try {
    return await exported("readPool")(stub.site);
  } finally {
    await stub.close();
  }
}

const stopped = (id, code = 1000) => ({ id, code, ownStop: true });

test("readPool lists the ids of clients in the order of the answer", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-2", "proxy-1"], [stopped("proxy-3")]);
  assert.deepEqual([...pool.ids], ["proxy-2", "proxy-1"]);
});

test("readPool asks the site once, with a cache-busting query and no-cache", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const stub = await serve({ clients: [] });
  try {
    await exported("readPool")(stub.site);
    assert.equal(stub.requests.length, 1);
    const url = new URL(stub.requests[0].url, stub.site);
    assert.equal(url.pathname, "/api/proxy-clients/health");
    assert.match(url.searchParams.get("verify") ?? "", /^\d+$/);
    assert.equal(stub.requests[0].headers["cache-control"], "no-cache");
  } finally {
    await stub.close();
  }
});

test("readPool rejects with the status when the pool answer failed, even if its body states left", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const stub = await serve({ clients: [], left: [stopped("proxy-1")] }, 502);
  try {
    await assert.rejects(exported("readPool")(stub.site), /proxy health answered 502/);
  } finally {
    await stub.close();
  }
});

test("readPool rejects with the status for every kind of failed answer", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  for (const status of [404, 500, 503]) {
    const stub = await serve({ clients: [] }, status);
    try {
      await assert.rejects(exported("readPool")(stub.site), new RegExp(`proxy health answered ${status}`));
    } finally {
      await stub.close();
    }
  }
});

test("unexplained is empty when every proxy of the before list is listed", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-1", "proxy-2", "proxy-3"], []);
  assert.deepEqual(exported("unexplained")(["proxy-1", "proxy-2"], pool), []);
});

test("unexplained is empty for a proxy that left by its own stop", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  for (const code of [1000, 1011]) {
    const pool = await poolOf([], [stopped("proxy-1", code)]);
    assert.deepEqual(exported("unexplained")(["proxy-1"], pool), [], `code ${code}`);
  }
});

test("unexplained is empty when every missing proxy left by its own stop", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [stopped("proxy-1", 1000), stopped("proxy-2", 1011)]);
  assert.deepEqual(exported("unexplained")(["proxy-1", "proxy-2"], pool), []);
});

test("unexplained names a missing proxy when left is absent", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], undefined);
  assert.deepEqual(exported("unexplained")(["proxy-1"], pool), ["proxy-1"]);
});

/** Pools that give no evidence of an own stop of `proxy-1`. */
const NO_EVIDENCE = [
  ["left is empty", []],
  ["left is a string", "proxy-1"],
  ["left is null", null],
  ["left is an object keyed by id", { "proxy-1": { code: 1000, ownStop: true } }],
  ["the entry has ownStop false", [{ id: "proxy-1", code: 1006, ownStop: false }]],
  ["the entry has ownStop false and the code of the server's own restart", [{ id: "proxy-1", code: 1012, ownStop: false }]],
  ["ownStop is the string true", [{ id: "proxy-1", code: 1000, ownStop: "true" }]],
  ["ownStop is the number 1", [{ id: "proxy-1", code: 1000, ownStop: 1 }]],
  ["ownStop is missing", [{ id: "proxy-1", code: 1000 }]],
  ["the entry names another proxy", [stopped("proxy-2")]],
  ["the code is a string", [{ id: "proxy-1", code: "1000", ownStop: true }]],
  ["the code is not an integer", [{ id: "proxy-1", code: 1000.5, ownStop: true }]],
  ["the code is missing", [{ id: "proxy-1", ownStop: true }]],
];
for (const [name, left] of NO_EVIDENCE) {
  test(`unexplained names a missing proxy when ${name}`, { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
    const pool = await poolOf([], left);
    assert.deepEqual(exported("unexplained")(["proxy-1"], pool), ["proxy-1"]);
  });
}

test("unexplained names a proxy missing from a non-empty list when left says nothing of it", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-2"], [stopped("proxy-3")]);
  assert.deepEqual(exported("unexplained")(["proxy-1", "proxy-2"], pool), ["proxy-1"]);
});

test("unexplained names only the proxies without evidence, in the order of the before list", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [stopped("proxy-2"), { id: "proxy-4", code: 1006, ownStop: false }]);
  assert.deepEqual(exported("unexplained")(["proxy-3", "proxy-2", "proxy-1", "proxy-4"], pool), ["proxy-3", "proxy-1", "proxy-4"]);
});

test("unexplained skips entries of left that are not objects and still counts the valid ones", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [null, 5, "proxy-1", [], stopped("proxy-1")]);
  assert.deepEqual(exported("unexplained")(["proxy-1", "proxy-2"], pool), ["proxy-2"]);
});

test("unexplained is empty for a listed proxy whatever left says of it", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-1"], [{ id: "proxy-1", code: 1006, ownStop: false }]);
  assert.deepEqual(exported("unexplained")(["proxy-1"], pool), []);
});

test("stoppedAlone is true for an empty list with left of own stops only", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  assert.equal(exported("stoppedAlone")(await poolOf([], [stopped("proxy-1")])), true);
  assert.equal(exported("stoppedAlone")(await poolOf([], [stopped("proxy-1", 1011)])), true);
  assert.equal(exported("stoppedAlone")(await poolOf([], [stopped("proxy-1"), stopped("proxy-2", 1011)])), true);
});

test("stoppedAlone is false for an empty list with an empty left", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  assert.equal(exported("stoppedAlone")(await poolOf([], [])), false);
});

test("stoppedAlone is false for an empty list when left is absent or not an array", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  for (const left of [undefined, null, "proxy-1", { "proxy-1": { code: 1000, ownStop: true } }]) {
    assert.equal(exported("stoppedAlone")(await poolOf([], left)), false, JSON.stringify(left));
  }
});

test("stoppedAlone is false when any entry of left is not an own stop", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  const other = { id: "proxy-2", code: 1006, ownStop: false };
  assert.equal(exported("stoppedAlone")(await poolOf([], [other])), false);
  assert.equal(exported("stoppedAlone")(await poolOf([], [stopped("proxy-1"), other])), false);
  assert.equal(exported("stoppedAlone")(await poolOf([], [other, stopped("proxy-1")])), false);
});

test("stoppedAlone is false for an entry that is not strictly an own stop or has no integer code", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  for (const entry of [
    { id: "proxy-1", code: 1000, ownStop: "true" },
    { id: "proxy-1", code: 1000, ownStop: 1 },
    { id: "proxy-1", code: 1000 },
    { id: "proxy-1", code: "1000", ownStop: true },
    { id: "proxy-1", ownStop: true },
  ]) {
    assert.equal(exported("stoppedAlone")(await poolOf([], [entry])), false, JSON.stringify(entry));
  }
});

test("stoppedAlone is false when a proxy is listed, even if another left by its own stop", { todo: "AC-11", timeout: CASE_TIMEOUT_MS }, async () => {
  assert.equal(exported("stoppedAlone")(await poolOf(["proxy-2"], [stopped("proxy-1")])), false);
});

test("verify-page.mjs imports and uses stoppedAlone", { todo: "AC-11" }, () => {
  const lines = readFileSync(path.join(INFRA, "scripts/verify-page.mjs"), "utf8").split("\n");
  assert.ok(lines.filter((line) => line.includes("stoppedAlone")).length >= 2, "stoppedAlone appears in an import and in a use");
  assert.ok(lines.some((line) => /^import .*stoppedAlone.* from "\.\/proxy-pool\.mjs";$/u.test(line)), "the import is from ./proxy-pool.mjs");
});
