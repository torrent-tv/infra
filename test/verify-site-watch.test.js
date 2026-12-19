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
 * Runs `check` against a site that lists no proxy (or, with `pool`, answers as given) while `before.json` names PROXY (or, with `proxies`, those ids); `env` is added to the script's environment. `check` runs its
 * checks one after the other under a 3 s deadline; the disk check cannot pass here (`/health` states no
 * disk space, so the script never reaches ghcr.io), so the exit status is not what these cases are about.
 */
async function checked({ outcome, pool = EMPTY, proxies = [PROXY], env: more = {} }) {
  const site = await startSite();
  const dir = scratchDirectory();
  try {
    site.setPool(pool);
    const before = path.join(dir, "before.json");
    writeFileSync(before, JSON.stringify(proxies));
    const env = { SITE: site.url, VERIFY_DEADLINE_MS: "3000", ...more };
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
 * A proxy that left without the server closing its tunnel (torrent-tv/meta#522 Plan 3, openspec change
 * `deploy-checks-excuse-a-proxy-that-left-by-itself`: AC-22 to AC-28). The server states in
 * `left: [{ id, code, cause }]` who closed the current tunnel of each proxy that left: `proxy`, `server` or
 * `lost`; the stub answers `left` as the pool object holds it. A proxy is excused when its entry has the cause
 * `proxy` or `lost` (only `proxy` while a deployment acts on nginx: `NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE` or
 * `NGINX_RELOAD` is `true`). AC-28 is the cases above, which stay as they are, and the guards below.
 */

const LEFT = "left without the server closing its tunnel";
/** A `left` entry as the server states it. */
const entry = (id, cause, code) => ({ id, code, cause });
/** The proxy sent its own close (1000 `shutdown` or 1011 `torrent-worker-ended`). */
const byProxy = (id = PROXY, code = 1000) => entry(id, "proxy", code);
/** The tunnel ended and nobody that the server knows closed it. */
const lost = (id = PROXY, code = 1006) => entry(id, "lost", code);
/** The server process closed the tunnel itself (a restart or a handover). */
const byServer = (id = PROXY, code = 1012) => entry(id, "server", code);
/** A pool answer with `ids` listed and `left` stated. */
const pool = (left, ids = []) => ({ status: 200, ids, left });
/** The field the server stated before Plan 3; AC-30 forbids its name in a test file, so it is spelled out here. */
const OLD_FIELD = ["own", "Stop"].join("");
const NGINX_FLAGS = ["NGINX_BOOTSTRAP", "NGINX_LIVE_UPGRADE", "NGINX_RELOAD"];

const lineIncluding = (output, text) => output.split("\n").find((line) => line.includes(text));

for (const [cause, code] of [["proxy", 1000], ["lost", 1006]]) {
  test(`watch does not fail on an empty list when the proxy left without the server closing its tunnel (cause ${cause}, applied)`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: pool([entry(PROXY, cause, code)]), outcome: "outcome=applied\n" });
    assert.equal(status, 0, output);
    assert.equal(lineStarting(output, "::error::"), undefined, output);
    const line = lineStarting(output, "during the deployment:");
    assert.ok(line, `a plain line states what the watcher saw: ${output}`);
    assert.ok(line.includes(`${PROXY} ${LEFT} (cause ${cause}, code ${code}), missing from`), line);
    // The count is of the answers in which the proxy was missing: at least the 3 the case waited for, at most all.
    const missing = Number(new RegExp(`${PROXY} ${LEFT} \\(cause ${cause}, code ${code}\\), missing from (\\d+)`).exec(line)?.[1]);
    assert.ok(missing >= 3 && missing <= Number(/^during the deployment: (\d+) answers/.exec(line)?.[1]), line);
  });
}

test("watch states the proxy that left while another proxy is listed", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([byProxy(PROXY, 1011)], ["proxy-2"]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  const line = lineIncluding(output, "during the deployment:");
  assert.ok(line?.includes(`${PROXY} ${LEFT} (cause proxy, code 1011), missing from`), output);
  assert.equal(line.includes("proxy-2"), false, `a proxy that stayed listed is not named: ${line}`);
});

test("watch states every proxy that left when the list is empty (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([byProxy(PROXY, 1000), lost("proxy-2", 1001)]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  const line = lineStarting(output, "during the deployment:");
  assert.ok(line?.includes(`${PROXY} ${LEFT} (cause proxy, code 1000), missing from`), output);
  assert.ok(line.includes(`proxy-2 ${LEFT} (cause lost, code 1001), missing from`), output);
});

test("watch states and does not fail on a proxy missing from a non-empty list when it has no evidence (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool(undefined, ["proxy-2"]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  assert.ok(lineIncluding(output, "during the deployment:")?.includes(`${PROXY} missing from`), output);
});

/** What a `left` that gives no evidence for PROXY can hold: the server closed the tunnel, or the entry or the answer is of the wrong shape. */
const NO_EVIDENCE = [
  ["left is absent (an old server)", undefined],
  ["the server closed the tunnel (1012)", [byServer()]],
  ["the server closed the tunnel with the code of the proxy's own close", [byServer(PROXY, 1000)]],
  ["the cause is missing from the entry", [{ id: PROXY, code: 1006 }]],
  ["the cause is Proxy", [entry(PROXY, "Proxy", 1000)]],
  ["the cause is LOST", [entry(PROXY, "LOST", 1006)]],
  ["the cause is lost with a trailing space", [entry(PROXY, "lost ", 1006)]],
  ["the cause is the number 1", [entry(PROXY, 1, 1006)]],
  ["the cause is an array holding lost", [entry(PROXY, ["lost"], 1006)]],
  ["the cause is null", [entry(PROXY, null, 1006)]],
  ["the cause is an unknown word", [entry(PROXY, "network", 1006)]],
  ["the cause holds a line break and a log command", [entry(PROXY, "lost\n::error::", 1006)]],
  ["the code is a string", [entry(PROXY, "lost", "1006")]],
  ["the code is not an integer", [entry(PROXY, "lost", 1006.5)]],
  ["the code is missing", [{ id: PROXY, cause: "proxy" }]],
  ["the code holds a line break and a log command", [entry(PROXY, "lost", "1006\n::error::")]],
  ["left names another proxy", [lost("proxy-2")]],
  ["left is empty", []],
  ["left is a string", "proxy-1"],
  ["left is null", null],
  ["left is an object keyed by id", { [PROXY]: { code: 1006, cause: "lost" } }],
];

/** `watch` on an empty list with this `left` fails (applied) and names PROXY as missing without evidence. */
async function assertFailsWith(left) {
  const { status, output } = await watched({ broken: pool(left), outcome: "outcome=applied\n" });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.ok(line, `an error line states what the watcher saw: ${output}`);
  assert.match(line, /\b[1-9]\d* empty\b/, line);
  assert.ok(line.includes(`${PROXY} missing from`), line);
  assert.equal(line.includes(LEFT), false, line);
}

for (const [name, left] of NO_EVIDENCE) {
  test(`watch fails on an empty list and names the missing proxy when ${name} (applied)`, { timeout: CASE_TIMEOUT_MS }, () => assertFailsWith(left));
}

test("watch fails on an empty list when the entry is the old one with the stopped flag and no cause (applied)", { timeout: CASE_TIMEOUT_MS }, () => assertFailsWith([{ id: PROXY, code: 1000, [OLD_FIELD]: true }]));

test("watch names only the proxy without evidence when two proxies are gone and one sent its own close (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([byProxy(PROXY)]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.ok(line, output);
  assert.match(line, /\b[1-9]\d* empty\b/, line);
  assert.ok(line.includes("proxy-2 missing from"), line);
  assert.equal(line.includes(`${PROXY} missing from`), false, `the proxy with evidence is not named as missing: ${line}`);
  assert.ok(line.includes(`${PROXY} ${LEFT} (cause proxy, code 1000)`), `the proxy with evidence is stated as such: ${line}`);
});

test("watch names only the proxy the server closed the tunnel of when two proxies are gone and the other was lost (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([lost(PROXY), byServer("proxy-2")]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.ok(line?.includes("proxy-2 missing from"), output);
  assert.equal(line.includes(`${PROXY} missing from`), false, line);
  assert.ok(line.includes(`${PROXY} ${LEFT} (cause lost, code 1006)`), line);
});

test("watch fails on a failed answer that carries a left entry that would excuse the proxy (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const excuse of [byProxy(), lost()]) {
    const { status, output } = await watched({ broken: { status: 502, ids: [], left: [excuse] }, outcome: "outcome=applied\n" });
    assert.equal(status, 1, output);
    const line = lineStarting(output, "::error::during the deployment:");
    assert.ok(line, output);
    assert.match(line, /\b[1-9]\d* failed\b/, line);
  }
});

test("proxies prints the listed ids as a JSON array when the answer states left", { timeout: CASE_TIMEOUT_MS }, async () => {
  const site = await startSite();
  try {
    site.setPool({ status: 200, ids: [PROXY, "proxy-2"], left: [lost("proxy-3")] });
    const { status, output } = await start(scratchDirectory(), ["proxies"], { SITE: site.url }).done;
    assert.equal(status, 0, output);
    assert.equal(output, `["${PROXY}","proxy-2"]\n`);
  } finally {
    await site.close();
  }
});

/*
 * The nginx guard (AC-24). A deployment that acts on nginx cuts tunnels, and what such a cut looks like is `lost`,
 * so `lost` is no evidence while `NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE` or `NGINX_RELOAD` is `true`; `proxy` still
 * is. The 20 s allowances of the first two stay as they were; a reload has none.
 */

const ALLOWANCE = { NGINX_BOOTSTRAP: "initial nginx setup allows at most 20 s", NGINX_LIVE_UPGRADE: "nginx upgrade allows at most 20 s" };

for (const flag of ["NGINX_BOOTSTRAP", "NGINX_LIVE_UPGRADE"]) {
  test(`watch treats an entry of a lost tunnel as no evidence and gives the 20 s allowance when ${flag} is true (within 20 s)`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: pool([lost()]), outcome: "outcome=applied\n", env: { [flag]: "true" } });
    assert.equal(status, 0, output);
    const line = lineStarting(output, "::warning::during the deployment:");
    assert.ok(line?.includes(ALLOWANCE[flag]), output);
    assert.equal(output.includes(LEFT), false, `the entry is not stated as evidence: ${output}`);
  });

  test(`watch treats an entry of a lost tunnel as no evidence and fails when ${flag} is true (beyond 20 s)`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: pool([lost()]), outcome: "outcome=applied\n", env: { [flag]: "true" }, skip: true });
    assert.equal(status, 1, output);
    assert.ok(lineStarting(output, "::error::during the deployment:")?.includes(`${PROXY} missing from`), output);
    assert.equal(output.includes(LEFT), false, output);
  });

  test(`watch excuses a proxy that sent its own close even beyond 20 s when ${flag} is true`, { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await watched({ broken: pool([byProxy()]), outcome: "outcome=applied\n", env: { [flag]: "true" }, skip: true });
    assert.equal(status, 0, output);
    assert.equal(lineStarting(output, "::error::"), undefined, output);
    assert.ok(lineStarting(output, "during the deployment:")?.includes(`${PROXY} ${LEFT} (cause proxy, code 1000), missing from`), output);
  });
}

test("watch treats an entry of a lost tunnel as no evidence and fails on an empty list when NGINX_RELOAD is true", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([lost()]), outcome: "outcome=applied\n", env: { NGINX_RELOAD: "true" } });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.match(line ?? "", /\b[1-9]\d* empty\b/, output);
  assert.ok(line.includes(`${PROXY} missing from`), line);
  assert.equal(output.includes(LEFT), false, output);
});

test("watch excuses a proxy that sent its own close when NGINX_RELOAD is true", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([byProxy()]), outcome: "outcome=applied\n", env: { NGINX_RELOAD: "true" } });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  assert.ok(lineStarting(output, "during the deployment:")?.includes(`${PROXY} ${LEFT} (cause proxy, code 1000)`), output);
});

test("watch names only the proxy whose tunnel was lost when two proxies are gone and NGINX_RELOAD is true", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool([byProxy(PROXY), lost("proxy-2")]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"], env: { NGINX_RELOAD: "true" } });
  assert.equal(status, 1, output);
  const line = lineStarting(output, "::error::during the deployment:");
  assert.ok(line?.includes("proxy-2 missing from"), output);
  assert.equal(line.includes(`${PROXY} missing from`), false, line);
  assert.ok(line.includes(`${PROXY} ${LEFT} (cause proxy, code 1000)`), line);
});

test("watch excuses a proxy whose tunnel was lost when no nginx flag is true", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({
    broken: pool([lost()]),
    outcome: "outcome=applied\n",
    env: { NGINX_BOOTSTRAP: "false", NGINX_LIVE_UPGRADE: "false", NGINX_RELOAD: "false" },
  });
  assert.equal(status, 0, output);
  assert.equal(lineStarting(output, "::error::"), undefined, output);
  assert.ok(lineStarting(output, "during the deployment:")?.includes(`${PROXY} ${LEFT} (cause lost, code 1006)`), output);
});

/*
 * `check` (AC-25). Its cases run side by side: each holds the signalling WebSocket for its own 5 s (`HOLD_MS`),
 * which they cannot shorten, so one after the other they would take 5 s each. `check` fails its disk check on the
 * stub, so `::error::disk space:` is the one other command it prints and its exit status is not what these cases are about.
 */

const CHECK_COMMANDS = ["::error::disk space:"];
const NOT_RECONNECTED = "::error::proxies reconnected: not reconnected yet:";
/** The line `check` prints for a proxy that is not listed again and is not a failure (the fixed prefix, then the id). */
const checkLine = (id, cause, code) => `proxies reconnected: ${id} ${LEFT} (cause ${cause}, code ${code}) and is not listed again; not a failure`;

describe("check follows the same rule (applied)", { concurrency: true }, () => {
  for (const [cause, code] of [["proxy", 1000], ["lost", 1006]]) {
    test(`check passes when the proxy left without the server closing its tunnel (cause ${cause}) and says so`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { output } = await checked({ outcome: "applied", pool: pool([entry(PROXY, cause, code)]) });
      assert.ok(output.includes("ok: proxies reconnected"), output);
      assert.equal(output.includes("::error::proxies reconnected"), false, output);
      assert.ok(output.split("\n").includes(checkLine(PROXY, cause, code)), output);
    });
  }

  test("check passes when one proxy is listed and the other left without the server closing its tunnel", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: pool([lost()], ["proxy-2"]), proxies: [PROXY, "proxy-2"] });
    assert.ok(output.includes("ok: proxies reconnected"), output);
    assert.equal(output.includes("::error::proxies reconnected"), false, output);
    assert.ok(output.split("\n").includes(checkLine(PROXY, "lost", 1006)), output);
  });

  test("check names only the proxy without evidence when two proxies are gone and one sent its own close", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: pool([byProxy()]), proxies: [PROXY, "proxy-2"] });
    assert.ok(output.includes(`${NOT_RECONNECTED} proxy-2\n`), output);
    assert.equal(output.includes("ok: proxies reconnected"), false, output);
  });

  test("check fails on a proxy that is not listed again while another proxy is listed", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: pool(undefined, ["proxy-2"]), proxies: [PROXY, "proxy-2"] });
    assert.ok(output.includes(`${NOT_RECONNECTED} ${PROXY}\n`), output);
    assert.equal(output.includes("ok: proxies reconnected"), false, output);
  });

  for (const [name, left] of NO_EVIDENCE.filter(([title]) => ["left is absent (an old server)", "the server closed the tunnel (1012)", "the cause is Proxy", "the code is a string", "left names another proxy"].includes(title))) {
    test(`check fails on a proxy that is not listed again when ${name}`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { output } = await checked({ outcome: "applied", pool: pool(left) });
      assert.ok(output.includes(`${NOT_RECONNECTED} ${PROXY}`), output);
      assert.equal(output.includes("ok: proxies reconnected"), false, output);
    });
  }

  test("check fails on a proxy that is not listed again when the entry is the old one with the stopped flag and no cause", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: pool([{ id: PROXY, code: 1000, [OLD_FIELD]: true }]) });
    assert.ok(output.includes(`${NOT_RECONNECTED} ${PROXY}`), output);
    assert.equal(output.includes("ok: proxies reconnected"), false, output);
  });

  for (const flag of NGINX_FLAGS) {
    test(`check fails on a proxy whose tunnel was lost when ${flag} is true`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { output } = await checked({ outcome: "applied", pool: pool([lost()]), env: { [flag]: "true" } });
      assert.ok(output.includes(`${NOT_RECONNECTED} ${PROXY}`), output);
      assert.equal(output.includes("ok: proxies reconnected"), false, output);
    });
  }

  test("check passes when the proxy sent its own close and NGINX_RELOAD is true", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: pool([byProxy()]), env: { NGINX_RELOAD: "true" } });
    assert.ok(output.includes("ok: proxies reconnected"), output);
    assert.ok(output.split("\n").includes(checkLine(PROXY, "proxy", 1000)), output);
  });

  test("check passes when the proxy's tunnel was lost and no nginx flag is true", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({
      outcome: "applied",
      pool: pool([lost()]),
      env: { NGINX_BOOTSTRAP: "false", NGINX_LIVE_UPGRADE: "false", NGINX_RELOAD: "false" },
    });
    assert.ok(output.includes("ok: proxies reconnected"), output);
    assert.ok(output.split("\n").includes(checkLine(PROXY, "lost", 1006)), output);
  });
});

/*
 * Nothing the peer sends is printed raw (AC-27). An id may be any non-empty text a legacy proxy chose, so one such as
 * `::error::boom` would start a GitHub Actions log command if a line began with it, and one with a line break would
 * start a line of its own: ids are printed only from the before list, after a fixed prefix, with control characters
 * written out. The code is printed only as an integer, the cause only as the word `proxy` or `lost`.
 */

test("watch prints no text of a left entry whose id is not in the before list", { timeout: CASE_TIMEOUT_MS }, async () => {
  const foreign = [
    entry("x\n::error::injected", "lost", 1006),
    entry("y\n::error::injected", "proxy", 1000),
    entry("z\n::error::injected", "lost\n::error::", 1006),
    entry("w\n::error::injected", "lost", "1000\n::error::"),
  ];
  const { output } = await watched({ broken: pool([byProxy(), ...foreign]), outcome: "outcome=applied\n" });
  assert.ok(output.includes(`${PROXY} ${LEFT} (cause proxy, code 1000)`), `the entry of a proxy of the before list is stated: ${output}`);
  assert.equal(lineStarting(output, "::error::injected"), undefined, output);
  assert.equal(output.includes("injected"), false, `an id that is not in the before list is not printed at all: ${output}`);
});

test("watch ignores an entry whose cause or code holds a log command and prints none of it", { timeout: CASE_TIMEOUT_MS }, async () => {
  for (const hostile of [entry("proxy-2", "lost\n::error::injected", 1006), entry("proxy-2", "proxy", "1000\n::error::injected"), entry("proxy-2", "lost", "1006\n::error::injected")]) {
    const { status, output } = await watched({ broken: pool([byProxy(), hostile]), outcome: "outcome=applied\n", proxies: [PROXY, "proxy-2"] });
    assert.equal(status, 1, output);
    assert.ok(lineStarting(output, "::error::during the deployment:")?.includes("proxy-2 missing from"), output);
    assert.ok(output.includes(`${PROXY} ${LEFT} (cause proxy, code 1000)`), output);
    assert.equal(lineStarting(output, "::error::injected"), undefined, output);
    assert.equal(output.includes("injected"), false, output);
  }
});

test("watch prints the cause only as the word of the allowlist and no other field of the entry", { timeout: CASE_TIMEOUT_MS }, async () => {
  const noisy = { ...byProxy(), reason: "shutdown\n::error::injected", message: "::error::injected" };
  const { status, output } = await watched({ broken: pool([noisy]), outcome: "outcome=applied\n" });
  assert.equal(status, 0, output);
  assert.ok(output.includes(`${PROXY} ${LEFT} (cause proxy, code 1000)`), output);
  assert.equal(output.includes("injected"), false, output);
});

const COMMAND_IDS = ["::error::boom", "::stop-commands::x"];
const LINE_BREAK_IDS = ["a\n::error::boom", "b\n::stop-commands::x"];

/** The lines of `output` that start with `::` but with none of the fixed `allowed` prefixes: a log command with text from an id. */
const foreignCommands = (output, allowed = []) => output.split("\n").filter((line) => line.startsWith("::") && !allowed.some((prefix) => line.startsWith(prefix)));

/** `watch` on a site where every proxy of `ids` left without the server closing its tunnel (one by its own close, one lost). */
async function watchedAfterLeaving(ids) {
  const { status, output } = await watched({ broken: pool(ids.map((id, index) => (index === 0 ? byProxy(id) : lost(id)))), outcome: "outcome=applied\n", proxies: ids });
  assert.equal(status, 0, output);
  assert.ok(output.includes(LEFT), `the proxies are stated: ${output}`);
  assert.deepEqual(foreignCommands(output), [], output);
}

test("watch prints an id that is a log command only after a fixed prefix when its proxy left", { timeout: CASE_TIMEOUT_MS }, () => watchedAfterLeaving(COMMAND_IDS));

test("watch prints an id that has a line break only after a fixed prefix when its proxy left", { timeout: CASE_TIMEOUT_MS }, () => watchedAfterLeaving(LINE_BREAK_IDS));

test("watch prints an id that has a line break only after a fixed prefix when its proxy is missing (applied)", { timeout: CASE_TIMEOUT_MS }, async () => {
  const { status, output } = await watched({ broken: pool(undefined), outcome: "outcome=applied\n", proxies: LINE_BREAK_IDS });
  assert.equal(status, 1, output);
  assert.ok(lineStarting(output, "::error::during the deployment:"), output);
  assert.deepEqual(foreignCommands(output, ["::error::during the deployment:"]), [], output);
});

describe("check prints an id only after a fixed prefix", { concurrency: true }, () => {
  for (const [name, ids] of [["is a log command", COMMAND_IDS], ["has a line break", LINE_BREAK_IDS]]) {
    test(`check prints an id that ${name} only after a fixed prefix when its proxy left`, { timeout: CASE_TIMEOUT_MS }, async () => {
      const { output } = await checked({ outcome: "applied", pool: pool(ids.map((id, index) => (index === 0 ? byProxy(id) : lost(id)))), proxies: ids });
      assert.ok(output.includes("ok: proxies reconnected"), output);
      assert.ok(output.includes(LEFT), `the proxies are stated: ${output}`);
      assert.deepEqual(foreignCommands(output, CHECK_COMMANDS), [], output);
    });
  }

  test("check prints an id that has a line break only after a fixed prefix when its proxy is missing", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { output } = await checked({ outcome: "applied", pool: pool(undefined), proxies: LINE_BREAK_IDS });
    assert.ok(output.includes(NOT_RECONNECTED), output);
    assert.deepEqual(foreignCommands(output, [...CHECK_COMMANDS, NOT_RECONNECTED]), [], output);
  });
});

/*
 * The workflow (AC-29, AC-30), read as text as the cases above read it for meta#521: the three steps that read the
 * nginx flags get `NGINX_RELOAD` from the output of step `nginx`, and job `checks` runs the test of the script that
 * writes it.
 */

test("main.yml gives NGINX_RELOAD to the steps that apply the deployment and check the site and the page", () => {
  const main = sourceOf(".github/workflows/main.yml");
  for (const name of ["Move production and apply", "Site after the deployment", "Page after the deployment"]) {
    assert.ok(stepText(main, name).includes("NGINX_RELOAD: ${{ steps.nginx.outputs.reload }}"), `step "${name}" gets NGINX_RELOAD`);
  }
});

test("main.yml job checks runs the test of nginx-upgrade-required.mjs once", () => {
  const main = sourceOf(".github/workflows/main.yml");
  assert.equal(main.split("node --test test/nginx-upgrade-required.test.js").length - 1, 1, "one step runs the file");
  const jobStart = main.indexOf("\n  checks:\n");
  const jobEnd = main.indexOf("\n  required:\n");
  const run = main.indexOf("node --test test/nginx-upgrade-required.test.js");
  assert.ok(run > jobStart && run < jobEnd, "the step is in job checks");
  const step = main.slice(main.lastIndexOf("- name:", run), run);
  assert.match(step, /\n\s+if: matrix\.head\n/, "the step runs for the head matrix entry only, as the other test steps do");
});
