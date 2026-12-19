/**
 * @file The pool answer of `scripts/proxy-pool.mjs`, which the deploy checks share
 * (torrent-tv/meta#522, openspec change `missing-proxies-never-fail-deploy`: AC-4 and AC-8).
 * `readPool(site)` reads `/api/proxy-clients/health` once and returns the listed ids; a failed answer
 * (a status that is not 2xx, a body that is not JSON, a body without `clients`) rejects, because a failed
 * answer is a server fault and a proxy that is not listed is not. `get` and `printable` are the request
 * and the escaping that the three deploy checks share. The module exports exactly these three.
 * A pool is only ever made by `readPool`, from a stub server on 127.0.0.1 that answers as the case says.
 * Infra has no test runner of its own; these cases use `node:test` on the Node of `.node-version`.
 * No torrent is involved and nothing leaves the loopback interface.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as proxyPool from "../scripts/proxy-pool.mjs";

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CASE_TIMEOUT_MS = 10_000;

/** A site on 127.0.0.1 whose pool endpoint answers `status` and `body` (text as it is, or any other value as JSON); `requests` collects what it was asked. */
async function serve(body, status = 200) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    response.writeHead(status, { "content-type": "application/json" });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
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
    return await proxyPool.readPool(stub.site);
  } finally {
    await stub.close();
  }
}

const stopped = (id, code = 1000) => ({ id, code, ownStop: true });

test("readPool lists the ids of clients in the order of the answer", { timeout: CASE_TIMEOUT_MS }, async () => {
  const pool = await poolOf(["proxy-2", "proxy-1"], [stopped("proxy-3")]);
  assert.deepEqual([...pool.ids], ["proxy-2", "proxy-1"]);
});

test("readPool resolves with no ids for a pool with 0 listed proxies, which is a successful answer", { timeout: CASE_TIMEOUT_MS }, async () => {
  assert.deepEqual([...(await poolOf([], undefined)).ids], []);
});

test("readPool returns the listed ids and nothing else, whatever left states", { timeout: CASE_TIMEOUT_MS, todo: "AC-8" }, async () => {
  assert.deepEqual(await poolOf(["proxy-1"], [stopped("proxy-2"), { id: "proxy-3", code: 1006, ownStop: false }]), { ids: ["proxy-1"] });
  assert.deepEqual(await poolOf([], undefined), { ids: [] });
});

test("readPool asks the site once, with a cache-busting query and no-cache", { timeout: CASE_TIMEOUT_MS }, async () => {
  const stub = await serve({ clients: [] });
  try {
    await proxyPool.readPool(stub.site);
    assert.equal(stub.requests.length, 1);
    const url = new URL(stub.requests[0].url, stub.site);
    assert.equal(url.pathname, "/api/proxy-clients/health");
    assert.match(url.searchParams.get("verify") ?? "", /^\d+$/);
    assert.equal(stub.requests[0].headers["cache-control"], "no-cache");
  } finally {
    await stub.close();
  }
});

test("readPool rejects with the status when the pool answer failed, even if its body states clients", { timeout: CASE_TIMEOUT_MS }, async () => {
  const stub = await serve({ clients: [{ id: "proxy-1" }], left: [stopped("proxy-2")] }, 502);
  try {
    await assert.rejects(proxyPool.readPool(stub.site), /proxy health answered 502/);
  } finally {
    await stub.close();
  }
});

test("readPool rejects with the status for every kind of failed answer", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const status of [404, 500, 503]) {
    const stub = await serve({ clients: [] }, status);
    try {
      await assert.rejects(proxyPool.readPool(stub.site), new RegExp(`proxy health answered ${status}`));
    } finally {
      await stub.close();
    }
  }
});

test("readPool rejects when the body of a 200 answer is not JSON", { timeout: CASE_TIMEOUT_MS }, async () => {
  const stub = await serve("not json");
  try {
    await assert.rejects(proxyPool.readPool(stub.site), SyntaxError);
  } finally {
    await stub.close();
  }
});

test("readPool rejects when the pool does not answer within 10 s", { timeout: 20_000 }, async (t) => {
  const server = createServer(() => {});
  // Closed by the runner even when the case times out, so a request that is never aborted cannot keep the process alive.
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await assert.rejects(proxyPool.readPool(`http://127.0.0.1:${server.address().port}`), { name: "TimeoutError" });
});

/** Bodies of a 200 answer that state no list of clients. */
const NO_CLIENTS = [
  ["an empty object", {}],
  ["an object with left only", { left: [stopped("proxy-1")] }],
  ["clients that is null", { clients: null }],
  ["clients that is an object", { clients: { id: "proxy-1" } }],
  ["null", null],
  ["an array", []],
];
for (const [name, body] of NO_CLIENTS) {
  test(`readPool rejects when the body of a 200 answer is ${name}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const stub = await serve(body);
    try {
      await assert.rejects(proxyPool.readPool(stub.site), TypeError);
    } finally {
      await stub.close();
    }
  });
}

test("printable writes every control character as \\uXXXX and keeps the rest of the text", () => {
  assert.equal(proxyPool.printable("a\n::error::boom"), "a\\u000a::error::boom");
  assert.equal(proxyPool.printable("a\r\nb\tc\u001bd\u007fe"), "a\\u000d\\u000ab\\u0009c\\u001bd\\u007fe");
  assert.equal(proxyPool.printable("proxy-1 ::error::boom é"), "proxy-1 ::error::boom é");
});

test("printable writes the line and paragraph separators as \\uXXXX", () => {
  assert.equal(proxyPool.printable("a\u2028b\u2029c"), "a\\u2028b\\u2029c");
});

test("printable turns a value that is not a string into text", () => {
  assert.equal(proxyPool.printable(7), "7");
});

test("the module exports get, printable and readPool and nothing else", { todo: "AC-8" }, () => {
  assert.deepEqual(Object.keys(proxyPool).sort(), ["get", "printable", "readPool"]);
});

test("no script, workflow or README names the removed evidence, rules and variable", { todo: "AC-8" }, () => {
  const removed = /isOwnStop|ownStops|onlyOwnStops|unexplained|stoppedAlone|leftAlone|ownStop|firstEmptyAt|lastEmptyAt|reconnectWithinAllowance|NGINX_LIVE_UPGRADE|nginxUpgrade|outputs\.upgrade/u;
  const filesUnder = (directory) => readdirSync(path.join(INFRA, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  for (const file of [path.join(INFRA, "README.md"), ...filesUnder("scripts"), ...filesUnder(".github")]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), removed, file);
  }
});
