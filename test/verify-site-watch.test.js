/**
 * @file The deploy checks of `scripts/verify-site.mjs` follow what the deployment applied
 * (torrent-tv/meta#521, openspec change `deploy-checks-follow-what-was-applied`: AC-1 to AC-8).
 * Infra has no test runner of its own; these cases use `node:test` on the Node of `.node-version`.
 *
 * Each case starts a stub HTTP server on 127.0.0.1 (a port the system picks) that plays the site,
 * and runs `node scripts/verify-site.mjs` against it with `SITE=http://127.0.0.1:<port>`, a scratch
 * working directory and a scratch `GITHUB_OUTPUT` file. The stub changes its proxy list when the case
 * says so, and the case waits for the stub's own count of answers, never for a fixed time.
 * Where the case needs the watcher to see a gap longer than the nginx allowance, a preload
 * (`--import`) moves the watcher's `Date.now` forward on SIGUSR2, so no case waits for real seconds.
 * Nothing leaves the loopback interface and no torrent is involved.
 *
 * The cases of AC-6, AC-7 and AC-8 read the workflow, the README and the script headers as text
 * (no YAML library, as `test/check-yq-install.test.js` does).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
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

/** A scratch working directory with the files `check` reads: the pinned server version and the nginx revision. */
function scratchDirectory() {
  caseNumber += 1;
  const dir = path.join(root, `case-${caseNumber}`);
  mkdirSync(path.join(dir, "nginx"), { recursive: true });
  writeFileSync(path.join(dir, "docker-compose.yml"), `image: ghcr.io/torrent-tv/server:1.2.3@sha256:${"a".repeat(64)}\n`);
  writeFileSync(path.join(dir, "nginx/revision.common"), 'return 200 "7\\n";\n');
  return dir;
}

/**
 * The site as the script sees it. `pool` is what `/api/proxy-clients/health` answers now; `setPool`
 * changes it. `poolAnswers(n)` resolves after n more answers of the pool endpoint. The answer
 * is `{ clients }` and, when the pool object has a `left` (any value), `left` as it is.
 */
async function startSite({ slot = "a" } = {}) {
  let pool = { status: 200, ids: [PROXY] };
  const waiters = [];
  const sockets = new Set();
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const send = (status, type, body) => {
      response.writeHead(status, { "content-type": type });
      response.end(body);
    };
    if (url.pathname === "/healthz") return send(200, "application/json", JSON.stringify({ version: "0.0.0", instance: { slot, state: "serving" } }));
    if (url.pathname === "/api/proxy-clients/health") {
      const { status, ids, left } = pool;
      for (const waiter of waiters) waiter.left -= 1;
      for (const waiter of waiters.filter((entry) => entry.left === 0)) waiter.resolve();
      waiters.splice(0, waiters.length, ...waiters.filter((entry) => entry.left > 0));
      return send(status, "application/json", JSON.stringify({ clients: ids.map((id) => ({ id })), left }));
    }
    if (url.pathname === "/") return send(200, "text/html", '<div id="torrent"></div>');
    if (url.pathname === "/domain/webrtc-proxy.js") return send(200, "application/javascript", "export {};");
    if (url.pathname === "/env.js") return send(200, "application/javascript", 'window.env = { version: "1.2.3" };');
    if (url.pathname === "/_infra/revision") return send(200, "text/plain", "7\n");
    return send(404, "text/plain", "not found");
  });
  server.on("upgrade", (request, socket) => {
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

for (const outcome of ["unchanged", "stale"]) {
  test(`watch states and does not fail on an empty list when doco-cd's outcome was ${outcome}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: EMPTY, outcome: `outcome=${outcome}\n` });
    assert.equal(status, 0, output);
    const line = lineStarting(output, "::warning::during the deployment:");
    assert.ok(line, `a warning line states what the watcher saw: ${output}`);
    assert.ok(line.includes(NOTHING_APPLIED), line);
    assert.ok(line.includes("missing from"), `the line names the proxy that was missing: ${line}`);
    assert.equal(lineStarting(output, "::error::"), undefined, output);
  });
}

test("watch takes the last outcome line of GITHUB_OUTPUT", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\nother=1\noutcome=unchanged\n" });
  assert.equal(status, 0, output);
  assert.ok(lineStarting(output, "::warning::during the deployment:")?.includes(NOTHING_APPLIED), output);
});

test("watch takes DEPLOY_OUTCOME before the GITHUB_OUTPUT file", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\n", env: { DEPLOY_OUTCOME: "unchanged" } });
  assert.equal(status, 0, output);
  assert.ok(lineStarting(output, "::warning::during the deployment:")?.includes(NOTHING_APPLIED), output);
});

test("watch takes DEPLOY_OUTCOME when there is no GITHUB_OUTPUT file", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, env: { DEPLOY_OUTCOME: "unchanged" } });
  assert.equal(status, 0, output);
  assert.ok(lineStarting(output, "::warning::during the deployment:")?.includes(NOTHING_APPLIED), output);
});

const FAILING_OUTCOMES = [
  ["outcome=applied", "applied", "outcome=applied\n"],
  ["outcome=unknown", "unknown", "outcome=unknown\n"],
  ["no outcome line", "no outcome line", "something=else\n"],
  ["no GITHUB_OUTPUT", "no GITHUB_OUTPUT", null],
];
for (const [, name, outcome] of FAILING_OUTCOMES) {
  test(`watch fails on an empty list and names the missing proxy when the outcome is ${name}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: EMPTY, outcome });
    assert.equal(status, 1, output);
    const line = lineStarting(output, "::error::during the deployment:");
    assert.ok(line, `an error line states what the watcher saw: ${output}`);
    assert.match(line, /\b[1-9]\d* empty\b/, line);
    assert.ok(line.includes(`${PROXY} missing from`), line);
    assert.equal(line.includes(NOTHING_APPLIED), false, line);
  });
}

test("watch fails when the last outcome line of GITHUB_OUTPUT is applied", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=unchanged\noutcome=applied\n" });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
});

test("watch states and does not fail on a failed answer when doco-cd's outcome was unchanged", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=unchanged\n" });
  assert.equal(status, 0, output);
  const line = lineStarting(output, "::warning::during the deployment:");
  assert.ok(line, `a warning line states what the watcher saw: ${output}`);
  assert.ok(line.includes(NOTHING_APPLIED), line);
  assert.match(line, /\b[1-9]\d* failed\b/, line);
});

test("watch fails on a failed answer when doco-cd's outcome was applied", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=applied\n" });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.ok(line, output);
  assert.match(line, /\b[1-9]\d* failed\b/, line);
});

test("watch allows an empty list during the nginx bootstrap while the gap stays within 20 s", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\n", env: { NGINX_BOOTSTRAP: "true" } });
  assert.equal(status, 0, output);
  const line = lineStarting(output, "::warning::during the deployment:");
  assert.ok(line?.includes("initial nginx setup allows at most 20 s"), output);
});

test("watch fails on an empty list during the nginx bootstrap when the gap is longer than 20 s", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\n", env: { NGINX_BOOTSTRAP: "true" }, skip: true });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
});

test("watch allows an empty list during the nginx upgrade while the gap stays within 20 s", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\n", env: { NGINX_LIVE_UPGRADE: "true" } });
  assert.equal(status, 0, output);
  const line = lineStarting(output, "::warning::during the deployment:");
  assert.ok(line?.includes("nginx upgrade allows at most 20 s"), output);
});

test("watch fails on an empty list during the nginx upgrade when the gap is longer than 20 s", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\n", env: { NGINX_LIVE_UPGRADE: "true" }, skip: true });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
});

test("watch fails on a failed answer during the nginx upgrade", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: BAD_GATEWAY, outcome: "outcome=applied\n", env: { NGINX_LIVE_UPGRADE: "true" } });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
});

test("watch only states an empty list when the server ran alone before the deployment", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: EMPTY, outcome: "outcome=applied\n", slot: "solo" });
  assert.equal(status, 0, output);
  const line = lineStarting(output, "during the deployment:");
  assert.ok(line?.includes("the server ran alone before the deployment"), output);
  assert.equal(lineStarting(output, "::"), undefined, output);
});

/**
 * Runs `check` against a site that lists no proxy (or, with `pool`, answers as given) while `before.json` names PROXY (or, with `proxies`, those ids). `check` runs its
 * checks one after the other under a 3 s deadline; the disk check cannot pass here (`/health` states no
 * disk space, so the script never reaches ghcr.io), so the exit status is not what these cases are about.
 */
async function checked({ outcome, pool = EMPTY, proxies = [PROXY] }) {
  const site = await startSite();
  const dir = scratchDirectory();
  try {
    site.setPool(pool);
    const before = path.join(dir, "before.json");
    writeFileSync(before, JSON.stringify(proxies));
    const env = { SITE: site.url, VERIFY_DEADLINE_MS: "3000" };
    if (outcome !== null) env.DEPLOY_OUTCOME = outcome;
    return await start(dir, ["check", before], env).done;
  } finally {
    await site.close();
  }
}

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

for (const outcome of ["applied", "unknown", null]) {
  test(`check fails on a proxy that is not listed again when the outcome is ${outcome ?? "not given"}`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome });
    assert.ok(output.includes(`::error::proxies reconnected: not reconnected yet: ${PROXY}`), output);
    assert.equal(output.includes("ok: proxies reconnected"), false, output);
  });
}

for (const outcome of ["unchanged", "stale"]) {
  test(`check does not read the proxy list when doco-cd's outcome was ${outcome}, so a failed answer of the pool passes`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome, pool: BAD_GATEWAY });
    assert.ok(output.includes("ok: proxies reconnected"), output);
    assert.equal(output.includes("::error::proxies reconnected"), false, output);
  });
}

test("check fails on a failed answer of the pool when the outcome was applied", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { output } = await checked({ outcome: "applied", pool: BAD_GATEWAY });
  assert.ok(output.includes("::error::proxies reconnected: proxy health answered 502"), output);
  assert.equal(output.includes("ok: proxies reconnected"), false, output);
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

test("main.yml runs the site check with the deployment's outcome and skips the page check when nothing was applied", () => {
  const main = sourceOf(".github/workflows/main.yml");
  const site = stepText(main, "Site after the deployment");
  assert.ok(site.includes("DEPLOY_OUTCOME: ${{ steps.deploy.outputs.outcome }}"), `the site step gets DEPLOY_OUTCOME: ${site}`);
  const page = stepText(main, "Page after the deployment");
  const condition = /^\s*if: (.*)$/m.exec(page)?.[1] ?? "";
  assert.ok(condition.includes("steps.deploy.outputs.outcome != 'stale'"), condition);
  assert.ok(condition.includes("steps.deploy.outputs.outcome != 'unchanged'"), condition);
});

test("main.yml job checks runs this test file once", () => {
  const main = sourceOf(".github/workflows/main.yml");
  assert.equal(main.split("node --test test/verify-site-watch.test.js").length - 1, 1, "one step runs the file");
  const jobStart = main.indexOf("\n  checks:\n");
  const jobEnd = main.indexOf("\n  required:\n");
  const run = main.indexOf("node --test test/verify-site-watch.test.js");
  assert.ok(run > jobStart && run < jobEnd, "the step is in job checks");
  const step = main.slice(main.lastIndexOf("- name:", run), run);
  assert.match(step, /\n\s+if: matrix\.head\n/, "the step runs for the head matrix entry only, as the yq-install step does");
});

test("README states the rule in 'How a change reaches the droplet' and in 'Two server slots'", () => {
  const readme = sourceOf("README.md");
  for (const heading of ["How a change reaches the droplet", "Two server slots"]) {
    assert.ok(flat(section(readme, heading)).includes("applied nothing"), `${heading} says that a deployment that applied nothing is not failed`);
  }
});

test("verify-site.mjs and the deploy.mjs header state the rule", () => {
  for (const file of ["scripts/verify-site.mjs", "scripts/deploy.mjs"]) {
    assert.ok(flat(sourceOf(file)).includes("applied nothing"), `${file} says that a deployment that applied nothing is not failed`);
  }
});

/*
 * A proxy that stopped itself (torrent-tv/meta#522, openspec change `deploy-checks-excuse-a-proxy-that-stopped`:
 * AC-7 to AC-12). The server states how a tunnel closed in `left: [{ id, code, ownStop }]` of the pool answer;
 * the stub answers `left` as the pool object holds it. AC-9 is the cases above, unchanged, and the two guards below.
 */

/** A `left` entry the server states for a proxy that closed its tunnel by its own stop. */
const stopped = (id = PROXY, code = 1000) => ({ id, code, ownStop: true });
/** A pool answer with `ids` listed and `left` stated. */
const pool = (left, ids = []) => ({ status: 200, ids, left });

const lineIncluding = (output, text) => output.split("\n").find((line) => line.includes(text));

test("watch does not fail on an empty list when the proxy left by its own stop (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([stopped()]), outcome: "outcome=applied\n" });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  const line = lineStarting(output, "during the deployment:");
  assert.ok(line, `a plain line states what the watcher saw: ${output}`);
  assert.ok(line.includes(`${PROXY} left by its own stop (code 1000), missing from`), line);
});

test("watch states the proxy that left by its own stop while another proxy is listed", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([stopped(PROXY, 1011)], ["proxy-2"]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  const line = lineIncluding(output, "during the deployment:");
  assert.ok(line?.includes(`${PROXY} left by its own stop (code 1011), missing from`), output);
  assert.equal(line.includes("proxy-2"), false, `a proxy that stayed listed is not named: ${line}`);
});

test("watch states every proxy that left by its own stop when the list is empty (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([stopped(PROXY, 1000), stopped("proxy-2", 1011)]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  const line = lineStarting(output, "during the deployment:");
  assert.ok(line?.includes(`${PROXY} left by its own stop (code 1000), missing from`), output);
  assert.ok(line.includes("proxy-2 left by its own stop (code 1011), missing from"), output);
});

test("watch states and does not fail on a proxy missing from a non-empty list when it has no evidence (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool(undefined, ["proxy-2"]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  assert.ok(lineIncluding(output, "during the deployment:")?.includes(`${PROXY} missing from`), output);
});

/** What a `left` that gives no evidence of an own stop of PROXY can hold. */
const NO_EVIDENCE = [
  ["left is absent (an old server)", undefined],
  ["left holds code 1006 with ownStop false", [{ id: PROXY, code: 1006, ownStop: false }]],
  ["left holds code 1012 with ownStop false", [{ id: PROXY, code: 1012, ownStop: false }]],
  ["ownStop is the string true", [{ id: PROXY, code: 1000, ownStop: "true" }]],
  ["ownStop is the number 1", [{ id: PROXY, code: 1000, ownStop: 1 }]],
  ["ownStop is missing from the entry", [{ id: PROXY, code: 1000 }]],
  ["left names another proxy", [stopped("proxy-2")]],
  ["left is empty", []],
  ["left is a string", "proxy-1"],
  ["left is null", null],
  ["left is an object keyed by id", { [PROXY]: { code: 1000, ownStop: true } }],
  ["the code of the own stop is a string", [{ id: PROXY, code: "1000", ownStop: true }]],
  ["the code of the own stop is not an integer", [{ id: PROXY, code: 1000.5, ownStop: true }]],
  ["the code of the own stop is missing", [{ id: PROXY, ownStop: true }]],
];
for (const [name, left] of NO_EVIDENCE) {
  test(`watch fails on an empty list and names the missing proxy when ${name} (applied)`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: pool(left), outcome: "outcome=applied\n" });
    assert.equal(status, 1, output);
    const line = lineStarting(output, "::error::during the deployment:");
    assert.ok(line, `an error line states what the watcher saw: ${output}`);
    assert.match(line, /\b[1-9]\d* empty\b/, line);
    assert.ok(line.includes(`${PROXY} missing from`), line);
    assert.equal(line.includes("left by its own stop"), false, line);
  });
}

test("watch names only the proxy without evidence when two proxies are gone and one left by its own stop (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([stopped(PROXY)]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.ok(line, output);
  assert.match(line, /\b[1-9]\d* empty\b/, line);
  assert.ok(line.includes("proxy-2 missing from"), line);
  assert.equal(line.includes(`${PROXY} missing from`), false, `the proxy with evidence is not named as missing: ${line}`);
  assert.ok(line.includes(`${PROXY} left by its own stop (code 1000)`), `the proxy with evidence is stated as such: ${line}`);
});

test("watch fails on a failed answer that carries a left entry of an own stop (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: { status: 502, ids: [], left: [stopped()] }, outcome: "outcome=applied\n" });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.ok(line, output);
  assert.match(line, /\b[1-9]\d* failed\b/, line);
});

test("proxies prints the listed ids as a JSON array when the answer states left", { timeout: CASE_TIMEOUT_MS }, async () => {
  const site = await startSite();
  try {
    site.setPool({ status: 200, ids: [PROXY, "proxy-2"], left: [stopped("proxy-3")] });
    const { status, output } = await start(scratchDirectory(), ["proxies"], { SITE: site.url }).done;
    assert.equal(status, 0, output);
    assert.equal(output, `["${PROXY}","proxy-2"]\n`);
  } finally {
    await site.close();
  }
});

test("check passes when the proxy left by its own stop and says so (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { output } = await checked({ outcome: "applied", pool: pool([stopped()]) });
  assert.ok(output.includes("ok: proxies reconnected"), output);
  assert.equal(output.includes("::error::proxies reconnected"), false, output);
  const line = lineIncluding(output, "left by its own stop");
  assert.ok(line?.includes(PROXY), `a line names the proxy that left by its own stop: ${output}`);
});

test("check passes when one proxy is listed and the other left by its own stop (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { output } = await checked({ outcome: "applied", pool: pool([stopped()], ["proxy-2"]), proxies: [PROXY, "proxy-2"] });
  assert.ok(output.includes("ok: proxies reconnected"), output);
  assert.equal(output.includes("::error::proxies reconnected"), false, output);
  assert.ok(lineIncluding(output, "left by its own stop")?.includes(PROXY), output);
});

test("check names only the proxy without evidence when two proxies are gone and one left by its own stop (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { output } = await checked({ outcome: "applied", pool: pool([stopped()]), proxies: [PROXY, "proxy-2"] });
  assert.ok(output.includes("::error::proxies reconnected: not reconnected yet: proxy-2\n"), output);
  assert.equal(output.includes("ok: proxies reconnected"), false, output);
});

const NO_EVIDENCE_FOR_CHECK = ["left is absent (an old server)", "left holds code 1006 with ownStop false", "ownStop is the string true", "left names another proxy"];
for (const [name, left] of NO_EVIDENCE.filter(([title]) => NO_EVIDENCE_FOR_CHECK.includes(title))) {
  test(`check fails on a proxy that is not listed again when ${name} (applied)`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: pool(left) });
    assert.ok(output.includes(`::error::proxies reconnected: not reconnected yet: ${PROXY}`), output);
    assert.equal(output.includes("ok: proxies reconnected"), false, output);
  });
}

test("check fails on a proxy that is not listed again while another proxy is listed (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { output } = await checked({ outcome: "applied", pool: pool(undefined, ["proxy-2"]), proxies: [PROXY, "proxy-2"] });
  assert.ok(output.includes(`::error::proxies reconnected: not reconnected yet: ${PROXY}\n`), output);
  assert.equal(output.includes("ok: proxies reconnected"), false, output);
});

test("watch prints no text of a left entry", { timeout: CASE_TIMEOUT_MS }, async () => {
  const hostile = { id: "x\n::error::injected", code: "1000\n::error::", ownStop: true };
  const hostileWithCode = { id: "y\n::error::injected", code: 1000, ownStop: true };
  const { output } = await watched({ broken: pool([stopped(), hostile, hostileWithCode]), outcome: "outcome=applied\n" });
  assert.ok(output.includes(`${PROXY} left by its own stop (code 1000)`), `the entry of a proxy of the before list is stated: ${output}`);
  assert.equal(lineStarting(output, "::error::injected"), undefined, output);
  assert.equal(output.includes("injected"), false, `an id that is not in the before list is not printed at all: ${output}`);
});

test("watch ignores a left entry whose code is not an integer and prints none of it", { timeout: CASE_TIMEOUT_MS }, async () => {
  const hostile = { id: "proxy-2", code: "1000\n::error::injected", ownStop: true };
  const { status, output } = await watched({ broken: pool([stopped(), hostile]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:")?.includes("proxy-2 missing from"), output);
  assert.ok(output.includes(`${PROXY} left by its own stop (code 1000)`), output);
  assert.equal(lineStarting(output, "::error::injected"), undefined, output);
  assert.equal(output.includes("injected"), false, output);
});

/*
 * An id of the before list is printed only after a fixed prefix (AC-12, Constraint 6): the server accepts any
 * non-empty id from a legacy proxy, so an id may be `::error::boom`, and a line that starts with it is a GitHub
 * Actions log command. An id with a line break would start a line of its own, so none may break the line.
 */

const COMMAND_IDS = ["::error::boom", "::stop-commands::x"];
const LINE_BREAK_IDS = ["a\n::error::boom", "b\n::stop-commands::x"];

/** The lines of `output` that start with `::` but with none of the fixed `allowed` prefixes: a log command with text from an id. */
const foreignCommands = (output, allowed = []) => output.split("\n").filter((line) => line.startsWith("::") && !allowed.some((prefix) => line.startsWith(prefix)));

/** `watch` on a site where every proxy of `ids` left by its own stop. */
async function watchedAfterOwnStops(ids) {
  const { status, output } = await watched({ broken: pool(ids.map((id) => stopped(id))), outcome: "outcome=applied\n", proxies: ids });
  assert.equal(status, 0, output);
  assert.ok(output.includes("left by its own stop"), `the proxies are stated: ${output}`);
  assert.deepEqual(foreignCommands(output), [], output);
}

test("watch prints an id that is a log command only after a fixed prefix when its proxy left by its own stop (applied)", { timeout: CASE_TIMEOUT_MS }, () => watchedAfterOwnStops(COMMAND_IDS));

test("watch prints an id that has a line break only after a fixed prefix when its proxy left by its own stop (applied)", { todo: "AC-12", timeout: CASE_TIMEOUT_MS }, () => watchedAfterOwnStops(LINE_BREAK_IDS));

test("watch prints an id that has a line break only after a fixed prefix when its proxy is missing (applied)", { todo: "AC-12", timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool(undefined), outcome: "outcome=applied\n", proxies: LINE_BREAK_IDS });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
  assert.deepEqual(foreignCommands(output, ["::error::during the deployment:"]), [], output);
});

/** `check` fails its disk check on the stub, so `::error::disk space:` is the one other command it prints. */
const CHECK_COMMANDS = ["::error::disk space:"];

for (const [name, ids] of [["is a log command", COMMAND_IDS], ["has a line break", LINE_BREAK_IDS]]) {
  test(`check prints an id that ${name} only after a fixed prefix when its proxy left by its own stop (applied)`, { todo: "AC-12", timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: pool(ids.map((id) => stopped(id))), proxies: ids });
    assert.ok(output.includes("ok: proxies reconnected"), output);
    assert.ok(output.includes("left by its own stop"), `the proxies are stated: ${output}`);
    assert.deepEqual(foreignCommands(output, CHECK_COMMANDS), [], output);
  });
}

test("check prints an id that has a line break only after a fixed prefix when its proxy is missing (applied)", { todo: "AC-12", timeout: CASE_TIMEOUT_MS }, async () => {
  const { output } = await checked({ outcome: "applied", pool: pool(undefined), proxies: LINE_BREAK_IDS });
  assert.ok(output.includes("::error::proxies reconnected: not reconnected yet:"), output);
  assert.deepEqual(foreignCommands(output, [...CHECK_COMMANDS, "::error::proxies reconnected: not reconnected yet:"]), [], output);
});
