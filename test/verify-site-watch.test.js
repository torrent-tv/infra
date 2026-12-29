/**
 * @file The deploy checks of `scripts/verify-site.mjs` follow what the deployment applied
 * (torrent-tv/meta#521, openspec change `deploy-checks-follow-what-was-applied`) and a missing proxy
 * never fails the deployment (torrent-tv/meta#522, openspec change `missing-proxies-never-fail-deploy`:
 * AC-1 to AC-5, AC-7, AC-8 and AC-9). A failed answer of `/api/proxy-clients/health` still fails.
 * Infra has no test runner of its own; these cases use `node:test` on the Node of `.node-version`.
 *
 * Each case starts a stub HTTP server on 127.0.0.1 (a port the system picks) that plays the site,
 * and runs `node scripts/verify-site.mjs` against it with `SITE=http://127.0.0.1:<port>`, a scratch
 * working directory and a scratch `GITHUB_OUTPUT` file. The stub changes its proxy list when the case
 * says so, and the case waits for the stub's own count of answers, never for a fixed time.
 * Where the case needs the watcher to see a gap longer than the nginx allowance, a preload
 * (`--import`) moves the watcher's `Date.now` forward on SIGUSR2, so no case waits for real seconds.
 * Every `check` run holds the signalling WebSocket for 5 s (`HOLD_MS`), which the cases cannot shorten,
 * so the cases that run `check` or `handover` run side by side.
 * Nothing leaves the loopback interface and no torrent is involved.
 *
 * The cases of AC-8 and AC-9 read the workflow, the README and the script headers as text
 * (no YAML library, as `test/check-yq-install.test.js` does).
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(INFRA, "scripts/verify-site.mjs");
const PROXY = "proxy-1";
const SKIP_MS = 25_000;
const CASE_TIMEOUT_MS = 60_000;
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const root = mkdtempSync(path.join(tmpdir(), "ttv-verify-site-"));
after(() => rmSync(root, { recursive: true, force: true }));

const sourceOf = (file) => readFileSync(path.join(INFRA, file), "utf8");
const flat = (text) => text.replace(/\s*\n\s*(\/\/\s*)?/g, " ");

let caseNumber = 0;

/** A scratch working directory with the files `check` reads: the pinned server version and the nginx revision. `slots` names the server slots of `handover`. */
function scratchDirectory({ slots = [] } = {}) {
  caseNumber += 1;
  const dir = path.join(root, `case-${caseNumber}`);
  mkdirSync(path.join(dir, "nginx"), { recursive: true });
  writeFileSync(path.join(dir, "docker-compose.yml"), `image: ghcr.io/torrent-tv/server:1.2.3@sha256:${"a".repeat(64)}\n${slots.map((slot) => `SERVER_SLOT: "${slot}"\n`).join("")}`);
  writeFileSync(path.join(dir, "nginx/revision.common"), 'return 200 "7\\n";\n');
  return dir;
}

/**
 * The site as the script sees it. `pool` is what `/api/proxy-clients/health` answers now; `setPool`
 * changes it. `poolAnswers(n)` resolves after n more answers of the pool endpoint. The answer
 * is `{ clients }` and, when the pool object has a `left` (any value), `left` as it is; a pool object
 * with a `body` answers that text as it is. `routes` replaces the answer of a path with
 * `[status, content type, body]`, `refuseUpgrade` makes the signalling WebSocket fail to open, and
 * `healthz` (a list of `/healthz` bodies) is answered one after the other, round and round.
 */
async function startSite({ slot = "a", routes = {}, refuseUpgrade = false, healthz = null } = {}) {
  let pool = { status: 200, ids: [PROXY] };
  let healthzAnswers = 0;
  let poolAsks = 0;
  const waiters = [];
  const sockets = new Set();
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const send = (status, type, body) => {
      response.writeHead(status, { "content-type": type });
      response.end(body);
    };
    if (routes[url.pathname]) return send(...routes[url.pathname]);
    if (url.pathname === "/healthz") {
      if (healthz) return send(200, "application/json", JSON.stringify(healthz[healthzAnswers++ % healthz.length]));
      return send(200, "application/json", JSON.stringify({ version: "0.0.0", instance: { slot, state: "serving" } }));
    }
    if (url.pathname === "/api/proxy-clients/health") {
      const { status, ids, left, body } = pool;
      poolAsks += 1;
      for (const waiter of waiters) waiter.left -= 1;
      for (const waiter of waiters.filter((entry) => entry.left === 0)) waiter.resolve();
      waiters.splice(0, waiters.length, ...waiters.filter((entry) => entry.left > 0));
      return send(status, "application/json", body ?? JSON.stringify({ clients: ids.map((id) => ({ id })), left }));
    }
    if (url.pathname === "/") return send(200, "text/html", '<div id="torrent"></div>');
    if (url.pathname === "/domain/webrtc-proxy.js") return send(200, "application/javascript", "export {};");
    if (url.pathname === "/env.js") return send(200, "application/javascript", 'window.env = { version: "1.2.3" };');
    if (url.pathname === "/_infra/revision") return send(200, "text/plain", "7\n");
    if (url.pathname === "/health") return send(200, "application/json", "{}");
    return send(404, "text/plain", "not found");
  });
  server.on("upgrade", (request, socket) => {
    if (refuseUpgrade) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}${WEBSOCKET_GUID}`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on("data", (frame) => {
      // A close frame (opcode 8) is answered with a close frame, so the client's close completes.
      if ((frame[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0x00]));
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    setPool: (next) => { pool = next; },
    poolAsks: () => poolAsks,
    poolAnswers: (count) => new Promise((resolve) => waiters.push({ left: count, resolve })),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const EMPTY = { status: 200, ids: [] };
const BAD_GATEWAY = { status: 502, ids: [] };
const NOT_JSON = { status: 200, ids: [], body: "not json" };
const NO_CLIENTS = { status: 200, ids: [], body: "{}" };

/** The answers of the pool that are failed answers, with the message of the one that has a status. */
const FAILED_ANSWERS = [
  ["a 502", BAD_GATEWAY, /proxy health answered 502/],
  ["a 200 with a body that is not JSON", NOT_JSON, /./],
  ["a 200 with a body without clients", NO_CLIENTS, /./],
];

/** A preload that moves the watcher's `Date.now` forward by SKIP_MS on SIGUSR2 and says so on stdout. */
const FAKE_CLOCK = `data:text/javascript,${encodeURIComponent(
  `let skew = 0; const real = Date.now; Date.now = () => real() + skew; process.on("SIGUSR2", () => { skew += ${SKIP_MS}; console.log("fake clock moved"); });`,
)}`;

/** The script as a child process, with its output collected and a way to wait for a line of it. */
function start(dir, args, env, { clock = false } = {}) {
  const child = spawn(process.execPath, [...(clock ? ["--import", FAKE_CLOCK] : []), SCRIPT, ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH, ...env },
    timeout: CASE_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  let output = "";
  const listeners = new Set();
  const take = (chunk) => {
    output += chunk;
    for (const listener of listeners) listener();
  };
  child.stdout.setEncoding("utf8").on("data", take);
  child.stderr.setEncoding("utf8").on("data", take);
  const done = new Promise((resolve) => child.on("close", (status) => resolve({ status, output })));
  return {
    child,
    done,
    output: () => output,
    waitFor: (text) => new Promise((resolve) => {
      const look = () => {
        if (output.includes(text)) {
          listeners.delete(look);
          resolve();
        }
      };
      listeners.add(look);
      look();
    }),
  };
}

const lineStarting = (output, prefix) => output.split("\n").find((line) => line.startsWith(prefix));
const lineIncluding = (output, text) => output.split("\n").find((line) => line.includes(text));
const errorLines = (output) => output.split("\n").filter((line) => line.startsWith("::error::"));

/**
 * Runs `watch` against a site whose proxy list is first whole and then `broken`, ends it with SIGTERM
 * after more answers of the broken kind (after the clock moved, when `skip`) and returns its exit status and output. `outcome` is the content
 * of the `GITHUB_OUTPUT` file (null: no such file). `proxies` are the ids listed first and named in `before.json`.
 */
async function watched({ broken, outcome = null, env = {}, slot = "a", skip = false, proxies = [PROXY] }) {
  const site = await startSite({ slot });
  const dir = scratchDirectory();
  try {
    site.setPool({ status: 200, ids: proxies });
    const before = path.join(dir, "before.json");
    writeFileSync(before, JSON.stringify(proxies));
    const variables = { SITE: site.url, ...env };
    if (outcome !== null) {
      variables.GITHUB_OUTPUT = path.join(dir, "github-output");
      writeFileSync(variables.GITHUB_OUTPUT, outcome);
    }
    const first = site.poolAnswers(1);
    const watcher = start(dir, ["watch", before], variables, { clock: skip });
    await first;
    site.setPool(broken);
    if (skip) {
      await site.poolAnswers(1);
      watcher.child.kill("SIGUSR2");
      await watcher.waitFor("fake clock moved");
      await site.poolAnswers(2);
    } else {
      await site.poolAnswers(3);
    }
    watcher.child.kill("SIGTERM");
    return await watcher.done;
  } finally {
    await site.close();
  }
}

const NOTHING_APPLIED = "doco-cd applied nothing, so this is not a failure";
const MISSING_DOES_NOT_FAIL = "a missing proxy does not fail the deployment";
/** What the README, the headers and the workflow comments say, in whatever position of a sentence. */
const RULE_TEXT = "missing proxy does not fail the deployment";

/** The outcomes with which doco-cd applied something or the watcher cannot tell: `[name, GITHUB_OUTPUT content]`. */
const APPLIED_OR_UNKNOWN = [
  ["outcome=applied", "outcome=applied\n"],
  ["outcome=unknown", "outcome=unknown\n"],
  ["no outcome line", "something=else\n"],
  ["no GITHUB_OUTPUT", null],
];

/*
 * A missing proxy never fails the deployment (AC-2): `watch` reports an empty list and a missing proxy in plain
 * lines, with no log command, and exits 0 in every state in which it failed before.
 */

/** What `watch` reports for an empty list while `missing` were connected before; the count of each proxy is that of the empty answers. */
function assertReported({ status, output }, missing = [PROXY]) {
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::"), undefined, `no log command is printed: ${output}`);
  const line = lineStarting(output, "during the deployment:");
  assert.ok(line, `a plain line states what the watcher saw: ${output}`);
  const empty = Number(/\b(\d+) empty\b/.exec(line)?.[1]);
  assert.ok(empty > 0, line);
  // The list was empty in every one of those answers, so each proxy that was connected before was missing from every one.
  for (const id of missing) assert.equal(Number(new RegExp(`${id} missing from (\\d+)`).exec(line)?.[1]), empty, line);
  assert.ok(line.includes(MISSING_DOES_NOT_FAIL), line);
  return line;
}

for (const [name, outcome] of APPLIED_OR_UNKNOWN) {
  test(`watch reports an empty list and does not fail when the outcome is ${name}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    assertReported(await watched({ broken: EMPTY, outcome }));
  });
}

for (const outcome of ["unchanged", "stale"]) {
  test(`watch reports an empty list as a plain line when doco-cd's outcome was ${outcome}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    assertReported(await watched({ broken: EMPTY, outcome: `outcome=${outcome}\n` }));
  });
}

test("watch reports an empty list when the server ran alone before the deployment", { timeout: CASE_TIMEOUT_MS }, async () => {
  const line = assertReported(await watched({ broken: EMPTY, outcome: "outcome=applied\n", slot: "solo" }));
  assert.ok(line.includes("the server ran alone before the deployment"), line);
});

test("watch reports an empty list when the gap is longer than 20 s", { timeout: CASE_TIMEOUT_MS }, async () => {
  assertReported(await watched({ broken: EMPTY, outcome: "outcome=applied\n", skip: true }));
});

for (const [variable, text] of [["NGINX_BOOTSTRAP", "the nginx bootstrap"], ["NGINX_LIVE_UPGRADE", "NGINX_LIVE_UPGRADE=true, which is no longer read"]]) {
  test(`watch reports an empty list with ${text}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    assertReported(await watched({ broken: EMPTY, outcome: "outcome=applied\n", env: { [variable]: "true" } }));
  });

  test(`watch reports an empty list with ${text} when the gap is longer than 20 s`, { timeout: CASE_TIMEOUT_MS }, async () => {
    assertReported(await watched({ broken: EMPTY, outcome: "outcome=applied\n", env: { [variable]: "true" }, skip: true }));
  });
}

test("watch names every proxy that is missing when the list is empty", { timeout: CASE_TIMEOUT_MS }, async () => {
  assertReported(await watched({ broken: EMPTY, outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] }), [PROXY, "proxy-2"]);
});

test("watch reports a proxy that is missing from a non-empty list and does not fail", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: { status: 200, ids: ["proxy-2"] }, outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::"), undefined, output);
  const line = lineStarting(output, "during the deployment:");
  assert.ok(line?.includes(`${PROXY} missing from`), output);
  assert.equal(line.includes("proxy-2"), false, `a proxy that stayed listed is not named: ${line}`);
  assert.ok(line.includes(MISSING_DOES_NOT_FAIL), line);
});

test("watch reports a proxy that is missing when the answer states left for it, as for any other", { timeout: CASE_TIMEOUT_MS }, async () => {
  const line = assertReported(await watched({ broken: { status: 200, ids: [], left: [{ id: PROXY, code: 1000, ownStop: true }] }, outcome: "outcome=applied\n" }));
  assert.equal(line.includes("left by its own stop"), false, line);
});

test("watch states that every proxy connected before was listed when none is missing", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: { status: 200, ids: [PROXY] }, outcome: "outcome=applied\n" });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::"), undefined, output);
  const line = lineStarting(output, "during the deployment:");
  assert.ok(line?.includes("every proxy connected before was listed every time"), output);
  assert.match(line, /\b0 failed, 0 empty\b/, line);
  assert.equal(line.includes(MISSING_DOES_NOT_FAIL), false, `nothing is missing, so the sentence is not printed: ${line}`);
});

test("watch counts no empty list when no proxy was connected before", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\n", proxies: [] });
  assert.equal(status, 0, output);
  const line = lineStarting(output, "during the deployment:");
  assert.match(line, /\b0 failed, 0 empty\b/, output);
  assert.ok(line.includes("every proxy connected before was listed every time"), line);
});

/*
 * A failed answer keeps its rule (AC-3): it fails the deployment when the server runs in two slots and
 * something was applied, except within the 20 s of the nginx bootstrap.
 */

for (const [name, outcome] of APPLIED_OR_UNKNOWN) {
  for (const [answer, broken, message] of FAILED_ANSWERS) {
    test(`watch fails on ${answer} when the outcome is ${name}`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { status, output } = await watched({ broken, outcome });
      assert.equal(status, 1, output);
      const line = lineStarting(output, "::error::during the deployment:");
      assert.ok(line, `an error line states what the watcher saw: ${output}`);
      assert.match(line, /\b[1-9]\d* failed\b/, line);
      assert.match(line, message, line);
      assert.equal(line.includes(NOTHING_APPLIED), false, line);
    });
  }
}

test("watch fails when the last outcome line of GITHUB_OUTPUT is applied", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=unchanged\noutcome=applied\n" });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
});

for (const outcome of ["unchanged", "stale"]) {
  test(`watch states and does not fail on a failed answer when doco-cd's outcome was ${outcome}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: `outcome=${outcome}\n` });
    assert.equal(status, 0, output);
    const line = lineStarting(output, "::warning::during the deployment:");
    assert.ok(line, `a warning line states what the watcher saw: ${output}`);
    assert.ok(line.includes(NOTHING_APPLIED), line);
    assert.match(line, /\b[1-9]\d* failed\b/, line);
  });
}

test("watch takes the last outcome line of GITHUB_OUTPUT", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=applied\nother=1\noutcome=unchanged\n" });
  assert.equal(status, 0, output);
  assert.ok(lineStarting(output, "::warning::during the deployment:")?.includes(NOTHING_APPLIED), output);
});

test("watch takes DEPLOY_OUTCOME before the GITHUB_OUTPUT file", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=applied\n", env: { DEPLOY_OUTCOME: "unchanged" } });
  assert.equal(status, 0, output);
  assert.ok(lineStarting(output, "::warning::during the deployment:")?.includes(NOTHING_APPLIED), output);
});

test("watch takes DEPLOY_OUTCOME when there is no GITHUB_OUTPUT file", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, env: { DEPLOY_OUTCOME: "unchanged" } });
  assert.equal(status, 0, output);
  assert.ok(lineStarting(output, "::warning::during the deployment:")?.includes(NOTHING_APPLIED), output);
});

test("watch allows failed answers during the nginx bootstrap while the gap stays within 20 s", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=applied\n", env: { NGINX_BOOTSTRAP: "true" } });
  assert.equal(status, 0, output);
  const line = lineStarting(output, "::warning::during the deployment:");
  assert.ok(line?.includes("recreating nginx allows at most 20 s"), output);
  assert.match(line, /\b[1-9]\d* failed\b/, line);
});

test("watch fails on failed answers during the nginx bootstrap when the gap is longer than 20 s", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=applied\n", env: { NGINX_BOOTSTRAP: "true" }, skip: true });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
});

test("watch fails on a failed answer when NGINX_LIVE_UPGRADE is true, which it no longer reads", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=applied\n", env: { NGINX_LIVE_UPGRADE: "true" } });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
});

test("watch only states a failed answer when the server ran alone before the deployment", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=applied\n", slot: "solo" });
  assert.equal(status, 0, output);
  const line = lineStarting(output, "during the deployment:");
  assert.ok(line?.includes("the server ran alone before the deployment"), output);
  assert.match(line, /\b[1-9]\d* failed\b/, line);
  assert.equal(lineStarting(output, "::"), undefined, output);
});

test("watch fails on a failed answer that carries a left entry", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: { status: 502, ids: [], left: [{ id: PROXY, code: 1000, ownStop: true }] }, outcome: "outcome=applied\n" });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.ok(line, output);
  assert.match(line, /\b[1-9]\d* failed\b/, line);
});

test("proxies prints the listed ids as a JSON array and ignores left", { timeout: CASE_TIMEOUT_MS }, async () => {
  const site = await startSite();
  try {
    site.setPool({ status: 200, ids: [PROXY, "proxy-2"], left: [{ id: "proxy-3", code: 1000, ownStop: true }] });
    const { status, output } = await start(scratchDirectory(), ["proxies"], { SITE: site.url }).done;
    assert.equal(status, 0, output);
    assert.equal(output, `["${PROXY}","proxy-2"]\n`);
  } finally {
    await site.close();
  }
});

test("proxies fails on a failed answer and prints no list", { timeout: CASE_TIMEOUT_MS }, async () => {
  const site = await startSite();
  try {
    site.setPool(BAD_GATEWAY);
    const { status, output } = await start(scratchDirectory(), ["proxies"], { SITE: site.url }).done;
    assert.notEqual(status, 0, output);
    assert.equal(output.includes("["), false, output);
    assert.match(output, /proxy health answered 502/, output);
  } finally {
    await site.close();
  }
});

/**
 * Runs `check` against a site that lists no proxy (or, with `pool`, answers as given) while `before.json` names PROXY (or, with `proxies`, those ids).
 * `site` are the options of the stub (`routes`, `refuseUpgrade`); `deadline` is `VERIFY_DEADLINE_MS`. `check` runs its checks one after the other
 * under that deadline; the disk check cannot pass here (`/health` states no disk space, so the script never reaches ghcr.io), so the
 * exit status is not what the proxy cases are about. Returns the exit status, the output, the job summary the script wrote and how often the pool was asked.
 */
async function checked({ outcome, pool = EMPTY, proxies = [PROXY], site: siteOptions = {}, deadline = "3000" }) {
  const site = await startSite(siteOptions);
  const dir = scratchDirectory();
  try {
    site.setPool(pool);
    const before = path.join(dir, "before.json");
    writeFileSync(before, JSON.stringify(proxies));
    const summaryFile = path.join(dir, "summary.md");
    const env = { SITE: site.url, VERIFY_DEADLINE_MS: deadline, GITHUB_STEP_SUMMARY: summaryFile };
    if (outcome !== null) env.DEPLOY_OUTCOME = outcome;
    const result = await start(dir, ["check", before], env).done;
    return { ...result, summary: existsSync(summaryFile) ? readFileSync(summaryFile, "utf8") : "", poolAsks: site.poolAsks() };
  } finally {
    await site.close();
  }
}

const NOT_LISTED = "proxies reconnected: not listed now, which does not fail the deployment: ";
const ALL_LISTED = "proxies reconnected: every proxy connected before is listed";
const linesOf = (text) => text.split("\n");

/** The one `::error::` line of a `check` against the stub is the disk check, which cannot pass offline: nothing else failed. */
function assertOnlyDiskFailed(output) {
  const errors = errorLines(output);
  assert.equal(errors.length, 1, output);
  assert.ok(errors[0].startsWith("::error::disk space:"), output);
}

/** `check` states `line` in its output and in the job summary and passes `proxies reconnected`. */
function assertStated({ output, summary }, line) {
  assert.ok(output.includes("ok: proxies reconnected"), output);
  assert.ok(linesOf(output).includes(line), `the output has the line ${line}: ${output}`);
  assert.ok(linesOf(summary).includes(line), `the job summary has the line ${line}: ${summary}`);
  assertOnlyDiskFailed(output);
}

/** Ids that are log commands or hold a line break: `[name, ids, how `printable` shows each]`. */
const HOSTILE_IDS = [
  ["is a log command", ["::error::boom", "::stop-commands::x"], ["::error::boom", "::stop-commands::x"]],
  ["has a line break", ["a\n::error::boom", "b\n::stop-commands::x"], ["a\\u000a::error::boom", "b\\u000a::stop-commands::x"]],
];

/** A pool answer whose `clients` and `left` carry ids that are not in the before list and would inject a log command. */
const HOSTILE_POOL = {
  status: 200,
  ids: ["x\n::error::injected"],
  left: [{ id: "y\n::error::injected", code: 1000, ownStop: true }, { id: "z\n::error::injected", code: "1000\n::error::injected", ownStop: true }],
};

describe("check and handover", { concurrency: true }, () => {
  test("check does not compare proxies when doco-cd's outcome was unchanged and says so", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "unchanged" });
    assert.ok(output.includes("ok: proxies reconnected"), output);
    assert.equal(output.includes("::error::proxies reconnected"), false, output);
    assert.match(output, /applied nothing/, output);
  });

  test("check does not compare proxies when doco-cd's outcome was stale", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "stale" });
    assert.ok(output.includes("ok: proxies reconnected"), output);
    assert.equal(output.includes("::error::proxies reconnected"), false, output);
  });

  /*
   * A proxy that is not listed passes `check` and is printed (AC-1).
   */

  for (const outcome of ["applied", "unknown", null]) {
    test(`check passes and states a proxy that is not listed when the outcome is ${outcome ?? "not given"}`, { timeout: CASE_TIMEOUT_MS }, async () => {
      assertStated(await checked({ outcome }), `${NOT_LISTED}${PROXY}`);
    });
  }

  test("check states that every proxy connected before is listed", { timeout: CASE_TIMEOUT_MS }, async () => {
    assertStated(await checked({ outcome: "applied", pool: { status: 200, ids: [PROXY] } }), ALL_LISTED);
  });

  test("check names only the proxy that is not listed while another proxy is listed", { timeout: CASE_TIMEOUT_MS }, async () => {
    assertStated(await checked({ outcome: "applied", pool: { status: 200, ids: ["proxy-2"] }, proxies: [PROXY, "proxy-2"] }), `${NOT_LISTED}${PROXY}`);
  });

  test("check names every proxy that is not listed, in the order of the before list", { timeout: CASE_TIMEOUT_MS }, async () => {
    assertStated(await checked({ outcome: "applied", proxies: [PROXY, "proxy-2"] }), `${NOT_LISTED}${PROXY}, proxy-2`);
  });

  test("check treats a proxy the answer states left for like any other that is not listed", { timeout: CASE_TIMEOUT_MS }, async () => {
    const result = await checked({ outcome: "applied", pool: { status: 200, ids: [], left: [{ id: PROXY, code: 1000, ownStop: true }] } });
    assertStated(result, `${NOT_LISTED}${PROXY}`);
    assert.equal(result.output.includes("own stop"), false, result.output);
  });

  test("check reads the pool once and does not wait for a proxy that is not listed", { timeout: CASE_TIMEOUT_MS }, async () => {
    // The deadline is long enough for the pool item to be tried again and again if it waited; the disk item fails until it, so the run lasts as long.
    const { output, poolAsks } = await checked({ outcome: "applied", deadline: "12000" });
    assert.ok(output.includes("ok: proxies reconnected"), output);
    assert.equal(poolAsks, 1, `the pool was asked ${poolAsks} times: ${output}`);
  });

  /*
   * A failed answer of the pool keeps failing `check` (AC-4), unless nothing was applied.
   */

  for (const [answer, pool, message] of FAILED_ANSWERS) {
    test(`check fails on ${answer} when the outcome was applied`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { output } = await checked({ outcome: "applied", pool });
      const line = lineStarting(output, "::error::proxies reconnected:");
      assert.ok(line, output);
      assert.match(line, message, line);
      assert.equal(output.includes("ok: proxies reconnected"), false, output);
    });
  }

  for (const outcome of ["unchanged", "stale"]) {
    test(`check does not read the proxy list when doco-cd's outcome was ${outcome}, so a failed answer of the pool passes`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { output } = await checked({ outcome, pool: BAD_GATEWAY });
      assert.ok(output.includes("ok: proxies reconnected"), output);
      assert.equal(output.includes("::error::proxies reconnected"), false, output);
      assert.match(output, /applied nothing/, output);
    });
  }

  /*
   * Every other check still fails, whatever the proxies do (AC-5): the stub pool is empty and before names a proxy.
   */

  const OTHER_CHECKS = [
    ["server version", { routes: { "/env.js": [200, "application/javascript", 'window.env = { version: "9.9.9" };'] } }, "/env.js reports 9.9.9, expected 1.2.3"],
    ["nginx revision", { routes: { "/_infra/revision": [200, "text/plain", "8\n"] } }, "nginx serves revision 8, expected 7"],
    ["static files", { routes: { "/": [200, "text/html", "<div></div>"] } }, "/ answered 200 without the page"],
    ["signalling WebSocket", { refuseUpgrade: true }, "failed to open"],
    ["disk space", {}, "/health states no disk space"],
  ];
  for (const [name, site, message] of OTHER_CHECKS) {
    test(`check fails on ${name} with exit 1 while the pool is empty`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { status, output } = await checked({ outcome: "applied", site });
      assert.equal(status, 1, output);
      const line = lineStarting(output, `::error::${name}:`);
      assert.ok(line, output);
      assert.ok(line.includes(message), line);
      assert.equal(output.includes(`ok: ${name}`), false, output);
    });
  }

  /** `handover` against a site whose `/healthz` answers `healthz` in turn, in a scratch directory with slots a and b. */
  async function handedOver(healthz, deadline) {
    const site = await startSite({ healthz });
    try {
      return await start(scratchDirectory({ slots: ["a", "b"] }), ["handover"], { SITE: site.url, VERIFY_DEADLINE_MS: deadline }).done;
    } finally {
      await site.close();
    }
  }

  const report = (version, slot, state) => ({ version, instance: { slot, state } });

  test("handover ends when the slot of the new version serves and the other stands by", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await handedOver([report("1.2.3", "a", "serving"), report("1.2.2", "b", "standby")], "120000");
    assert.equal(status, 0, output);
    assert.ok(output.includes("ok: the handover to 1.2.3 ended"), output);
  });

  test("handover fails when the slot of the new version stands by while the other serves", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await handedOver([report("1.2.3", "b", "standby"), report("1.2.2", "a", "serving")], "120000");
    assert.equal(status, 1, output);
    assert.ok(output.includes("::error::the slot running 1.2.3 stands by while the other serves: "), output);
    assert.ok(output.includes("b=1.2.3 standby"), output);
  });

  test("handover fails when the new version does not appear within VERIFY_DEADLINE_MS", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await handedOver([report("1.2.2", "a", "serving")], "1000");
    assert.equal(status, 1, output);
    assert.ok(output.includes("::error::no handover to 1.2.3 after"), output);
  });

  /*
   * An id is printed only from the before list, after a fixed prefix and with its control characters written out (AC-7):
   * the server accepts any non-empty id from a legacy proxy, so an id may be `::error::boom`, and a line that starts with
   * it is a GitHub Actions log command. An id with a line break would start a line of its own. Text of the pool answer is never printed.
   */

  /** `check` fails its disk check on the stub, so `::error::disk space:` is the one other command it prints. */
  const CHECK_COMMANDS = ["::error::disk space:"];

  for (const [name, ids, shown] of HOSTILE_IDS) {
    test(`check prints an id that ${name} only after a fixed prefix when its proxy is not listed`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { output } = await checked({ outcome: "applied", proxies: ids });
      assert.ok(linesOf(output).includes(`${NOT_LISTED}${shown.join(", ")}`), output);
      assert.deepEqual(foreignCommands(output, CHECK_COMMANDS), [], output);
    });
  }

  test("check prints no text of a pool answer", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: HOSTILE_POOL });
    assert.equal(output.includes("injected"), false, output);
  });
});

/** The lines of `output` that start with `::` but with none of the fixed `allowed` prefixes: a log command with text from an id. */
function foreignCommands(output, allowed = []) {
  return output.split("\n").filter((line) => line.startsWith("::") && !allowed.some((prefix) => line.startsWith(prefix)));
}

for (const [name, ids, shown] of HOSTILE_IDS) {
  test(`watch prints an id that ${name} only after a fixed prefix when its proxy is missing`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\n", proxies: ids });
    assert.equal(status, 0, output);
    assert.deepEqual(foreignCommands(output), [], output);
    assert.ok(output.includes(`proxies missing at times: ${shown[0]} missing from`), output);
    assert.ok(output.includes(`, ${shown[1]} missing from`), output);
  });
}

test("watch prints no text of a pool answer", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { output } = await watched({ broken: HOSTILE_POOL, outcome: "outcome=applied\n" });
  assert.ok(lineStarting(output, "during the deployment:")?.includes(`${PROXY} missing from`), output);
  assert.equal(output.includes("injected"), false, `an id that is only in the pool answer is not printed at all: ${output}`);
});

/** The text of the step named `name` in a workflow file, up to the next step. */
function stepText(text, name) {
  const start = text.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `step "${name}" exists`);
  const rest = text.slice(start + 1);
  const next = rest.search(/^\s*- (name|uses):|^ {2}[a-z-]+:$/m);
  return text.slice(start, next === -1 ? undefined : start + 1 + next);
}

/** The text of a README section from its `###` heading to the next heading. */
function section(text, heading) {
  const start = text.indexOf(`\n### ${heading}\n`);
  assert.notEqual(start, -1, `README has the section "${heading}"`);
  const rest = text.slice(start + 1);
  const next = rest.slice(4).search(/^#{2,3} /m);
  return next === -1 ? rest : rest.slice(0, next + 4);
}

/** The comment at the top of a script, up to its first line that is not a `//` line, as one line. */
function header(file) {
  const lines = sourceOf(file).split("\n");
  return flat(lines.slice(0, lines.findIndex((line) => !line.startsWith("//"))).join("\n"));
}

/** The `#` comment lines of a workflow step, as one line. */
const stepComments = (step) => step.split("\n").filter((line) => /^\s*#/.test(line)).map((line) => line.replace(/^\s*#\s?/, "")).join(" ");

test("main.yml runs the site check with the deployment's outcome and skips the page check when nothing was applied", () => {
  const main = sourceOf(".github/workflows/main.yml");
  const site = stepText(main, "Site after the deployment");
  assert.ok(site.includes("DEPLOY_OUTCOME: ${{ steps.deploy.outputs.outcome }}"), `the site step gets DEPLOY_OUTCOME: ${site}`);
  const page = stepText(main, "Page after the deployment");
  const condition = /^\s*if: (.*)$/m.exec(page)?.[1] ?? "";
  assert.ok(condition.includes("steps.deploy.outputs.outcome != 'stale'"), condition);
  assert.ok(condition.includes("steps.deploy.outputs.outcome != 'unchanged'"), condition);
});

/** The test file `file` is run by exactly one step of job `checks`, and only for the head matrix entry, as the yq-install step is. */
function assertRunByOneStepOfChecks(file) {
  const main = sourceOf(".github/workflows/main.yml");
  const command = `node --test ${file}`;
  assert.equal(main.split(command).length - 1, 1, "one step runs the file");
  const jobStart = main.indexOf("\n  checks:\n");
  const jobEnd = main.indexOf("\n  required:\n");
  const run = main.indexOf(command);
  assert.ok(run > jobStart && run < jobEnd, "the step is in job checks");
  const step = main.slice(main.lastIndexOf("- name:", run), run);
  assert.match(step, /\n\s+if: matrix\.head\n/, "the step runs for the head matrix entry only, as the yq-install step does");
}

test("main.yml job checks runs this test file once", () => {
  assertRunByOneStepOfChecks("test/verify-site-watch.test.js");
});

test("main.yml job checks runs the page check's test file once", () => {
  assertRunByOneStepOfChecks("test/verify-page.test.js");
});

test("main.yml names no step after a proxy that left by its own stop", () => {
  assert.doesNotMatch(sourceOf(".github/workflows/main.yml"), /- name: .*excuse a proxy/);
});

test("README states the rule in 'How a change reaches the droplet' and in 'Two server slots'", () => {
  const readme = sourceOf("README.md");
  for (const heading of ["How a change reaches the droplet", "Two server slots"]) {
    assert.ok(flat(section(readme, heading)).includes("applied nothing"), `${heading} says that a deployment that applied nothing is not failed`);
  }
});

test("README states that a missing proxy does not fail the deployment in 'How a change reaches the droplet' and in 'Two server slots'", () => {
  const readme = sourceOf("README.md");
  for (const heading of ["How a change reaches the droplet", "Two server slots"]) {
    assert.ok(flat(section(readme, heading)).includes(RULE_TEXT), `${heading} says that a missing proxy does not fail the deployment`);
  }
});

test("verify-site.mjs and the deploy.mjs header state the rule", () => {
  for (const file of ["scripts/verify-site.mjs", "scripts/deploy.mjs"]) {
    assert.ok(flat(sourceOf(file)).includes("applied nothing"), `${file} says that a deployment that applied nothing is not failed`);
  }
});

test("the headers of verify-site.mjs and verify-page.mjs state that a missing proxy does not fail the deployment", () => {
  for (const file of ["scripts/verify-site.mjs", "scripts/verify-page.mjs"]) {
    assert.ok(header(file).includes(RULE_TEXT), `the header of ${file} says that a missing proxy does not fail the deployment`);
  }
});

test("the comments of the steps 'Move production and apply' and 'Page after the deployment' state that a missing proxy does not fail the deployment", () => {
  const main = sourceOf(".github/workflows/main.yml");
  for (const name of ["Move production and apply", "Page after the deployment"]) {
    assert.ok(stepComments(stepText(main, name)).includes(RULE_TEXT), `the comments of "${name}" say that a missing proxy does not fail the deployment`);
  }
});

test("README, the scripts and main.yml no longer speak of an own stop", () => {
  for (const file of ["README.md", ".github/workflows/main.yml", ...readdirSync(path.join(INFRA, "scripts")).filter((name) => name.endsWith(".mjs")).map((name) => `scripts/${name}`)]) {
    assert.doesNotMatch(flat(sourceOf(file)), /own stop/i, file);
  }
});

/*
 * The dead code is gone (AC-8): `nginx-upgrade-required.mjs` states only whether nginx bootstraps; the names of the removed
 * evidence, rule and variable are in no script, workflow or README (the module's exports are checked in test/proxy-pool.test.js).
 */

/**
 * What `nginx-upgrade-required.mjs` writes to `GITHUB_OUTPUT` for a repository whose `docker-compose.yml` is `first` at one commit and
 * `second` at the next. `files` (path to the text of each commit) are committed beside it.
 */
function nginxOutput(first, second, files = {}) {
  caseNumber += 1;
  const dir = path.join(root, `repository-${caseNumber}`);
  mkdirSync(dir);
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir, env, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  const write = (compose, version) => {
    writeFileSync(path.join(dir, "docker-compose.yml"), compose);
    for (const [file, texts] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), texts[version]);
    }
    git("add", "-A");
  };
  write(first, 0);
  git("commit", "-q", "-m", "first");
  write(second, 1);
  git("commit", "-q", "--allow-empty", "-m", "second");
  const output = path.join(dir, "github-output");
  execFileSync(process.execPath, [path.join(INFRA, "scripts/nginx-upgrade-required.mjs"), "HEAD~1", "HEAD"], { cwd: dir, env: { ...env, GITHUB_OUTPUT: output }, stdio: "pipe" });
  return readFileSync(output, "utf8");
}

const compose = (nginxImage, helperImage) => `services:\n  nginx:\n    image: ${nginxImage}\n  nginx-upgrade:\n    image: ${helperImage}\n`;

test("nginx-upgrade-required writes bootstrap=false and nothing else when the nginx service is unchanged", () => {
  assert.equal(nginxOutput(compose("nginx:1", "helper:1"), compose("nginx:1", "helper:1")), "bootstrap=false\n");
});

test("nginx-upgrade-required writes bootstrap=true and nothing else when the nginx service changed", () => {
  assert.equal(nginxOutput(compose("nginx:1", "helper:1"), compose("nginx:2", "helper:1")), "bootstrap=true\n");
});

test("nginx-upgrade-required writes bootstrap=false when only the helper image changed", () => {
  assert.equal(nginxOutput(compose("nginx:1", "helper:1"), compose("nginx:1", "helper:2")), "bootstrap=false\n");
});

/** The `nginx` service with a mounted directory that its label leaves to a reload, a mounted script, and a script of the helper. */
const MOUNTS = `services:
  nginx:
    image: nginx:1
    volumes:
      - ./nginx:/etc/nginx/conf.d:ro
      - ./scripts/nginx-supervisor.sh:/scripts/nginx-supervisor.sh:ro
      - static:/var/www/static:ro
    labels:
      cd.doco.deployment.recreate.ignore: "{bindMounts: [/etc/nginx/conf.d]}"
      cd.doco.deployment.recreate.ignore.signal: "SIGHUP"
  nginx-upgrade:
    image: helper:1
    volumes:
      - ./scripts/nginx-upgrade.sh:/scripts/nginx-upgrade.sh:ro
`;

test("nginx-upgrade-required writes bootstrap=true when only a file mounted into the nginx service changed", () => {
  assert.equal(nginxOutput(MOUNTS, MOUNTS, { "scripts/nginx-supervisor.sh": ["one\n", "two\n"] }), "bootstrap=true\n");
});

test("nginx-upgrade-required writes bootstrap=false when the changed file is mounted at a target the label names", () => {
  assert.equal(nginxOutput(MOUNTS, MOUNTS, { "nginx/default.conf": ["one\n", "two\n"] }), "bootstrap=false\n");
});

test("nginx-upgrade-required writes bootstrap=false when the changed file is mounted into another service only", () => {
  assert.equal(nginxOutput(MOUNTS, MOUNTS, { "scripts/nginx-upgrade.sh": ["one\n", "two\n"] }), "bootstrap=false\n");
});

const SITE = `services:
  nginx:
    image: nginx:1
    volumes:
      - ./site:/var/www/site:ro
`;

test("nginx-upgrade-required writes bootstrap=true when a file inside a directory mounted into the nginx service changed", () => {
  assert.equal(nginxOutput(SITE, SITE, { "site/index.html": ["one\n", "two\n"] }), "bootstrap=true\n");
});

test("the nginx service of docker-compose.yml mounts each ./ target the label does not name before those it names", () => {
  const text = readFileSync(path.join(INFRA, "docker-compose.yml"), "utf8");
  const service = text.slice(text.indexOf("\n  nginx:\n"), text.indexOf("\n  nginx-upgrade:\n"));
  const named = (service.match(/^ {6}cd\.doco\.deployment\.recreate\.ignore: "\{bindMounts: \[([^\]]*)\]\}"/m)?.[1] ?? "")
    .split(",").map((target) => target.trim());
  const flags = [...service.matchAll(/^ {6}- \.\/[^:\n]+:([^:\n]+)/gm)].map((match) => named.includes(match[1]));
  assert.ok(flags.includes(true) && flags.includes(false), service);
  assert.deepEqual(flags, [...flags].sort((a, b) => Number(a) - Number(b)), service);
});
