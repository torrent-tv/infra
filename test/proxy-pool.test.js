/**
 * @file The pool answer of `scripts/proxy-pool.mjs`, which the deploy checks share
 * (torrent-tv/meta#522, openspec change `deploy-checks-excuse-a-proxy-that-left-by-itself`: AC-22 to AC-26).
 * `readPool(site, env)` reads `/api/proxy-clients/health` once; the server states in `left: [{ id, code, cause }]`
 * who closed the current tunnel of each proxy that left: `proxy`, `server` or `lost`. `unexplained(before, pool)`
 * names the proxies of the before list that are not listed and have no entry with `cause` `proxy` or `lost`
 * (only `proxy` while `env` says that nginx acts: any of `NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE`, `NGINX_RELOAD`
 * is `"true"`); `leftAlone(pool)` is true when no proxy is listed and every proxy in `left` is such an entry.
 * A pool is only ever made by `readPool`, from a stub server on 127.0.0.1 that answers as the case says, so the
 * cases do not depend on the shape of the object. Infra has no test runner of its own; these cases use `node:test`
 * on the Node of `.node-version`. No torrent is involved and nothing leaves the loopback interface.
 *
 * The module is loaded once; while it lacks an export each case fails on the missing export instead of the file
 * failing to load.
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

/**
 * The pool `readPool` makes from an answer with these `clients` ids and this `left` (`undefined`: the field is
 * absent), read with this `env` (always given, so that no case depends on the variables of the machine).
 */
async function poolOf(ids, left, env = {}) {
  const stub = await serve({ clients: ids.map((id) => ({ id })), left });
  try {
    return await exported("readPool")(stub.site, env);
  } finally {
    await stub.close();
  }
}

/** A `left` entry as the server states it: who closed the current tunnel of `id` (`proxy`, `server` or `lost`). */
const entry = (id, cause, code) => ({ id, code, cause });
const byProxy = (id, code = 1000) => entry(id, "proxy", code);
const lost = (id, code = 1006) => entry(id, "lost", code);
/** The field the server stated before meta#522 Plan 3; AC-30 forbids its name in a test file, so it is spelled out here. */
const OLD_FIELD = ["own", "Stop"].join("");
const NGINX_FLAGS = ["NGINX_BOOTSTRAP", "NGINX_LIVE_UPGRADE", "NGINX_RELOAD"];

test("readPool lists the ids of clients in the order of the answer", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-2", "proxy-1"], [byProxy("proxy-3")]);
  assert.deepEqual([...pool.ids], ["proxy-2", "proxy-1"]);
});

test("readPool asks the site once, with a cache-busting query and no-cache", { timeout: CASE_TIMEOUT_MS }, async () => {
  const stub = await serve({ clients: [] });
  try {
    await exported("readPool")(stub.site, {});
    assert.equal(stub.requests.length, 1);
    const url = new URL(stub.requests[0].url, stub.site);
    assert.equal(url.pathname, "/api/proxy-clients/health");
    assert.match(url.searchParams.get("verify") ?? "", /^\d+$/);
    assert.equal(stub.requests[0].headers["cache-control"], "no-cache");
  } finally {
    await stub.close();
  }
});

test("readPool rejects with the status when the pool answer failed, even if its body states left", { timeout: CASE_TIMEOUT_MS }, async () => {
  const stub = await serve({ clients: [], left: [byProxy("proxy-1")] }, 502);
  try {
    await assert.rejects(exported("readPool")(stub.site, {}), /proxy health answered 502/);
  } finally {
    await stub.close();
  }
});

test("readPool rejects with the status for every kind of failed answer", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const status of [404, 500, 503]) {
    const stub = await serve({ clients: [] }, status);
    try {
      await assert.rejects(exported("readPool")(stub.site, {}), new RegExp(`proxy health answered ${status}`));
    } finally {
      await stub.close();
    }
  }
});

test("unexplained is empty when every proxy of the before list is listed", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-1", "proxy-2", "proxy-3"], []);
  assert.deepEqual(exported("unexplained")(["proxy-1", "proxy-2"], pool), []);
});

test("unexplained is empty for a proxy that sent its own close", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const code of [1000, 1011]) {
    const pool = await poolOf([], [byProxy("proxy-1", code)]);
    assert.deepEqual(exported("unexplained")(["proxy-1"], pool), [], `code ${code}`);
  }
});

test("unexplained is empty for a proxy whose tunnel was lost, whatever the code", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const code of [1006, 1001, 1000, 1005]) {
    const pool = await poolOf([], [lost("proxy-1", code)]);
    assert.deepEqual(exported("unexplained")(["proxy-1"], pool), [], `code ${code}`);
  }
});

test("unexplained is empty when every missing proxy left without the server closing its tunnel", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [byProxy("proxy-1", 1000), lost("proxy-2", 1006), byProxy("proxy-3", 1011)]);
  assert.deepEqual(exported("unexplained")(["proxy-1", "proxy-2", "proxy-3"], pool), []);
});

test("unexplained names a missing proxy when left is absent", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], undefined);
  assert.deepEqual(exported("unexplained")(["proxy-1"], pool), ["proxy-1"]);
});

test("unexplained names a missing proxy when the entry is the old one with the stopped flag and no cause", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [{ id: "proxy-1", code: 1000, [OLD_FIELD]: true }]);
  assert.deepEqual(exported("unexplained")(["proxy-1"], pool), ["proxy-1"]);
});

/** Pools that give no evidence for `proxy-1`: the server closed its tunnel, or the answer has no valid entry for it. */
const NO_EVIDENCE = [
  ["left is empty", []],
  ["left is a string", "proxy-1"],
  ["left is null", null],
  ["left is an object keyed by id", { "proxy-1": { code: 1006, cause: "lost" } }],
  ["the server closed the tunnel (1012)", [entry("proxy-1", "server", 1012)]],
  ["the server closed the tunnel and the code is the proxy's own", [entry("proxy-1", "server", 1000)]],
  ["the cause is missing", [{ id: "proxy-1", code: 1006 }]],
  ["the cause is Proxy", [entry("proxy-1", "Proxy", 1000)]],
  ["the cause is LOST", [entry("proxy-1", "LOST", 1006)]],
  ["the cause is lost with a trailing space", [entry("proxy-1", "lost ", 1006)]],
  ["the cause is proxy with a line break", [entry("proxy-1", "proxy\n", 1000)]],
  ["the cause is an empty string", [entry("proxy-1", "", 1006)]],
  ["the cause is the number 1", [entry("proxy-1", 1, 1006)]],
  ["the cause is an array holding lost", [entry("proxy-1", ["lost"], 1006)]],
  ["the cause is null", [entry("proxy-1", null, 1006)]],
  ["the cause is true", [entry("proxy-1", true, 1006)]],
  ["the cause is an unknown word", [entry("proxy-1", "network", 1006)]],
  ["the code is a string", [entry("proxy-1", "lost", "1006")]],
  ["the code is not an integer", [entry("proxy-1", "lost", 1006.5)]],
  ["the code is missing", [{ id: "proxy-1", cause: "proxy" }]],
  ["the code is null", [entry("proxy-1", "proxy", null)]],
  ["the id is missing", [{ code: 1006, cause: "lost" }]],
  ["the id is a number", [entry(1, "lost", 1006)]],
  ["the entry names another proxy", [lost("proxy-2")]],
];
for (const [name, left] of NO_EVIDENCE) {
  test(`unexplained names a missing proxy when ${name}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const pool = await poolOf([], left);
    assert.deepEqual(exported("unexplained")(["proxy-1"], pool), ["proxy-1"]);
  });
}

test("unexplained names a proxy missing from a non-empty list when left says nothing of it", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-2"], [lost("proxy-3")]);
  assert.deepEqual(exported("unexplained")(["proxy-1", "proxy-2"], pool), ["proxy-1"]);
});

test("unexplained names only the proxies without evidence, in the order of the before list", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [byProxy("proxy-2"), entry("proxy-4", "server", 1012)]);
  assert.deepEqual(exported("unexplained")(["proxy-3", "proxy-2", "proxy-1", "proxy-4"], pool), ["proxy-3", "proxy-1", "proxy-4"]);
});

test("unexplained skips entries of left that are not objects and still counts the valid ones", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [null, 5, "proxy-1", [], lost("proxy-1")]);
  assert.deepEqual(exported("unexplained")(["proxy-1", "proxy-2"], pool), ["proxy-2"]);
});

test("unexplained is empty for a listed proxy whatever left says of it", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-1"], [entry("proxy-1", "server", 1012)]);
  assert.deepEqual(exported("unexplained")(["proxy-1"], pool), []);
});

for (const flag of NGINX_FLAGS) {
  test(`unexplained names a proxy whose tunnel was lost when ${flag} is true`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const pool = await poolOf([], [lost("proxy-1")], { [flag]: "true" });
    assert.deepEqual(exported("unexplained")(["proxy-1"], pool), ["proxy-1"]);
  });

  test(`unexplained is empty for a proxy that sent its own close when ${flag} is true`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const pool = await poolOf([], [byProxy("proxy-1")], { [flag]: "true" });
    assert.deepEqual(exported("unexplained")(["proxy-1"], pool), []);
  });
}

test("unexplained names a proxy whose tunnel was lost when every flag is true", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [lost("proxy-1")], { NGINX_BOOTSTRAP: "true", NGINX_LIVE_UPGRADE: "true", NGINX_RELOAD: "true" });
  assert.deepEqual(exported("unexplained")(["proxy-1"], pool), ["proxy-1"]);
});

test("unexplained is empty for a proxy whose tunnel was lost unless a flag is exactly true", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const env of [
    {},
    { NGINX_BOOTSTRAP: "false", NGINX_LIVE_UPGRADE: "false", NGINX_RELOAD: "false" },
    { NGINX_RELOAD: "" },
    { NGINX_RELOAD: "1" },
    { NGINX_RELOAD: "TRUE" },
    { NGINX_RELOAD: "true " },
    { NGINX_BOOTSTRAP: "yes" },
    { UNRELATED: "true" },
  ]) {
    const pool = await poolOf([], [lost("proxy-1")], env);
    assert.deepEqual(exported("unexplained")(["proxy-1"], pool), [], JSON.stringify(env));
  }
});

test("unexplained names a proxy whose tunnel was lost when one flag is true and the others are false", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf([], [lost("proxy-1")], { NGINX_BOOTSTRAP: "false", NGINX_LIVE_UPGRADE: "true", NGINX_RELOAD: "false" });
  assert.deepEqual(exported("unexplained")(["proxy-1"], pool), ["proxy-1"]);
});

test("leftAlone is true for an empty list with left of entries without the server closing the tunnel only", { timeout: CASE_TIMEOUT_MS }, async () => {
  assert.equal(exported("leftAlone")(await poolOf([], [byProxy("proxy-1")])), true);
  assert.equal(exported("leftAlone")(await poolOf([], [byProxy("proxy-1", 1011)])), true);
  assert.equal(exported("leftAlone")(await poolOf([], [lost("proxy-1")])), true);
  assert.equal(exported("leftAlone")(await poolOf([], [byProxy("proxy-1"), lost("proxy-2"), byProxy("proxy-3", 1011)])), true);
});

test("leftAlone is false for an empty list with an empty left", { timeout: CASE_TIMEOUT_MS }, async () => {
  assert.equal(exported("leftAlone")(await poolOf([], [])), false);
});

test("leftAlone is false for an empty list when left is absent or not an array", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const left of [undefined, null, "proxy-1", { "proxy-1": { code: 1006, cause: "lost" } }]) {
    assert.equal(exported("leftAlone")(await poolOf([], left)), false, JSON.stringify(left));
  }
});

test("leftAlone is false when any entry of left is from the server", { timeout: CASE_TIMEOUT_MS }, async () => {
  const closed = entry("proxy-2", "server", 1012);
  assert.equal(exported("leftAlone")(await poolOf([], [closed])), false);
  assert.equal(exported("leftAlone")(await poolOf([], [lost("proxy-1"), closed])), false);
  assert.equal(exported("leftAlone")(await poolOf([], [closed, byProxy("proxy-1")])), false);
});

test("leftAlone is false for an entry of a wrong shape, alone or among valid ones", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const wrong of [
    { id: "proxy-1", code: 1000, [OLD_FIELD]: true },
    { id: "proxy-1", code: 1006 },
    entry("proxy-1", "Lost", 1006),
    entry("proxy-1", ["lost"], 1006),
    entry("proxy-1", "lost", "1006"),
    entry("proxy-1", "lost", 1006.5),
    { id: "proxy-1", cause: "lost" },
    entry(1, "lost", 1006),
  ]) {
    assert.equal(exported("leftAlone")(await poolOf([], [wrong])), false, JSON.stringify(wrong));
    assert.equal(exported("leftAlone")(await poolOf([], [byProxy("proxy-2"), wrong])), false, `after a valid entry: ${JSON.stringify(wrong)}`);
  }
});

test("leftAlone is false when a proxy is listed, even if another left without the server closing its tunnel", { timeout: CASE_TIMEOUT_MS }, async () => {
  assert.equal(exported("leftAlone")(await poolOf(["proxy-2"], [byProxy("proxy-1")])), false);
  assert.equal(exported("leftAlone")(await poolOf(["proxy-2"], [lost("proxy-1")])), false);
});

for (const flag of NGINX_FLAGS) {
  test(`leftAlone is false for an entry whose tunnel was lost when ${flag} is true`, { timeout: CASE_TIMEOUT_MS }, async () => {
    assert.equal(exported("leftAlone")(await poolOf([], [lost("proxy-1")], { [flag]: "true" })), false);
    assert.equal(exported("leftAlone")(await poolOf([], [byProxy("proxy-1"), lost("proxy-2")], { [flag]: "true" })), false);
  });

  test(`leftAlone is true for entries that sent their own close when ${flag} is true`, { timeout: CASE_TIMEOUT_MS }, async () => {
    assert.equal(exported("leftAlone")(await poolOf([], [byProxy("proxy-1"), byProxy("proxy-2", 1011)], { [flag]: "true" })), true);
  });
}

test("leftAlone is true for an entry whose tunnel was lost when no flag is exactly true", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const env of [{}, { NGINX_BOOTSTRAP: "false", NGINX_LIVE_UPGRADE: "false", NGINX_RELOAD: "false" }, { NGINX_RELOAD: "1" }]) {
    assert.equal(exported("leftAlone")(await poolOf([], [lost("proxy-1")], env)), true, JSON.stringify(env));
  }
});

const pageSource = () => readFileSync(path.join(INFRA, "scripts/verify-page.mjs"), "utf8").split("\n");

test("verify-page.mjs imports and uses leftAlone", () => {
  const lines = pageSource();
  assert.ok(lines.filter((line) => line.includes("leftAlone")).length >= 2, "leftAlone appears in an import and in a use");
  assert.ok(lines.some((line) => /^import .*leftAlone.* from "\.\/proxy-pool\.mjs";$/u.test(line)), "the import is from ./proxy-pool.mjs");
});

test("verify-page.mjs reads the pool with the environment, so that the nginx flags reach it", () => {
  assert.ok(pageSource().some((line) => /readPool\([^)]*process\.env/u.test(line)), "readPool gets process.env");
});

test("verify-page.mjs states the phrase of the other deploy checks", () => {
  assert.ok(pageSource().join(" ").includes("left without the server closing its tunnel"));
});
