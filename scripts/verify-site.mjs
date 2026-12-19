// Checks what a deployment must leave behind, from outside, without a torrent.
//
//   node scripts/verify-site.mjs proxies > before.json      # before applying
//   node scripts/verify-site.mjs check before.json           # after applying
//   node scripts/verify-site.mjs disk                        # daily
//   node scripts/verify-site.mjs watch before.json           # while applying, until SIGTERM
//   node scripts/verify-site.mjs handover                    # after applying, until it ends
//
// `handover` waits for the server's own handover to end, which doco-cd does not
// wait for: doco-cd reports a deployment done once the new slot's container
// runs, while that instance serves only after every proxy that follows moves has
// reached it (torrent-tv/meta#94). That took 0.5 s in most releases and 610 s
// on 2026-10-06, when the one proxy's main thread stalled for about a minute at
// a time (torrent-tv/meta#140), so no fixed window fits it. The wait reads each
// slot's state from `/healthz` and ends when the slot running the newest pinned
// version serves and no slot is still starting, taking over, handing over or
// draining. While a handover is under way it waits without a deadline; the
// deadline applies only to the new version not appearing at all. It fails at
// once when the new version's slot stands by while the other one serves.
//
// `watch` asks for the list of proxies again and again, each request as soon
// as the previous one is answered, for as long as the deployment runs, and on
// SIGTERM states what a page connecting at those moments found: answers that
// failed, lists that were empty while proxies had been connected before, and
// how often each of those proxies was missing. The server runs in two slots and
// hands over at a release (torrent-tv/meta#94), so failed answers fail the
// deployment except during the one-time nginx bootstrap. An empty list fails
// unless nginx is being bootstrapped or its helper image is changing and the
// observed gap stays within the measured allowance. A server that ran alone before the deployment cannot hand over,
// and then the result is only stated. The result is also only stated when the
// outcome of deploy.mjs is `stale` or `unchanged`, the cases where doco-cd
// applied nothing: `unchanged` is doco-cd skipping the deployment, which also
// covers its poll applying the commit first and a re-run of a deployment that
// applied before, and for those the watcher still compares and reports the
// missing proxies but does not fail, and `check` skips `proxies reconnected`. During an nginx binary upgrade, old proxy
// WebSockets reconnect after the old workers drain; only this proxy-list gap
// may use the allowance. HTTP failures during routine upgrades stay fatal.
//
// A proxy that restarts by itself is away from the pool for 202 s to 489 s (35 stops measured in
// torrent-tv/meta#522), longer than the 120 s that `check` waits. The server states who closed the current
// tunnel of each proxy that left in `left: [{ id, code, cause }]` of the pool answer: `proxy`, `server` or
// `lost`. A missing proxy whose entry has an integer `code` and `cause` `proxy` or `lost` has left without
// the server closing its tunnel: `watch` does not count it for an empty list, states it as
// `<id> left without the server closing its tunnel (cause <c>, code <n>), missing from <count>` and does
// not fail on it, and `check` passes `proxies reconnected` and states it too, without waiting for it. In a
// deployment that acts on nginx (`NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE` or `NGINX_RELOAD` is `true`)
// only `proxy` counts, because nginx's own cuts of a tunnel look like `lost`. Every other missing proxy
// (`left` absent, as on a server older than the field, `cause` `server` or any other value, another id)
// keeps the rule above, including the nginx allowances. Only ids from the `before` list, integer codes and
// the matching word of the allowlist are printed, never text the server sent, and an id only after a
// fixed prefix and with its control characters written out (`printable` of `proxy-pool.mjs`).
//
// `check` reads the expected server version from docker-compose.yml and the expected
// nginx revision from nginx/revision.common, and verifies on the live sites:
//   1. webauth.courses serves index.html and an ES module as application/javascript;
//   2. /env.js (cache-busted, no-cache) reports the expected server version;
//   3. /_infra/revision equals the revision of this commit (nginx accepted it);
//   4. wss://webauth.courses/ws/browser-signal opens and stays open;
//   5. every proxy connected before is listed again within 120 s or left without the
//      server closing its tunnel (see above), unless doco-cd applied nothing (outcome `stale` or
//      `unchanged`), when it is skipped and says so, without asking the pool
//      (the workflow does not run `check` for `stale`);
//   6. the droplet has room for the next server image (see `disk` below).
// It retries each check until DEADLINE_MS, so a container that is still starting
// is waited for, and it writes the time each check took into the job summary.
import { appendFileSync, readFileSync } from "node:fs";

import { handoverVerdict } from "./handover-verdict.mjs";
import { get, printable, readPool, unexplained } from "./proxy-pool.mjs";

const SITE = process.env.SITE ?? "https://webauth.courses";
const DEADLINE_MS = Number(process.env.VERIFY_DEADLINE_MS ?? 120_000);
const RETRY_MS = 3_000;
const HOLD_MS = 5_000;
const NGINX_RECONNECT_MS = 20_000;

// What doco-cd did with this deployment: `stale`, `applied`, `unchanged` or
// `unknown`. The watcher runs in the step that writes it, so it reads the last
// `outcome=` line of the file `GITHUB_OUTPUT`; a later step gets it as
// `DEPLOY_OUTCOME`.
function outcome() {
  if (process.env.DEPLOY_OUTCOME) return process.env.DEPLOY_OUTCOME;
  try {
    const lines = readFileSync(process.env.GITHUB_OUTPUT, "utf8").split("\n").filter((line) => line.startsWith("outcome="));
    return lines.length ? lines.at(-1).slice("outcome=".length) : null;
  } catch {
    // silent-ok: no output file or no line yet means the outcome is not known, and then the checks stay strict.
    return null;
  }
}

// `stale` and `unchanged` are the outcomes of deploy.mjs where doco-cd applied
// nothing in this run; `unchanged` also covers a skip because its poll or an
// earlier attempt applied the commit. The pool checks trust that verdict.
const nothingApplied = () => ["stale", "unchanged"].includes(outcome());

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const proxies = async () => (await readPool(SITE, process.env)).ids;

function holdWebSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`${url} did not open`));
    }, 10_000);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      setTimeout(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.close();
          resolve();
        } else {
          reject(new Error(`${url} closed within ${HOLD_MS} ms`));
        }
      }, HOLD_MS);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`${url} failed to open`));
    });
  });
}

// The server runs in two slots, and the slot with the newer version serves, so
// the version the site must report is the newest one pinned.
const compareVersions = (a, b) => {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};
const newestPinnedServer = () => {
  const pins = [...readFileSync("docker-compose.yml", "utf8").matchAll(/ghcr\.io\/torrent-tv\/server:([0-9]+\.[0-9]+\.[0-9]+)@(sha256:[0-9a-f]{64})/g)]
    .map(([, version, digest]) => ({ version, digest }));
  if (pins.length === 0) throw new Error("docker-compose.yml names no pinned server image");
  return pins.reduce((newest, pin) => (compareVersions(pin.version, newest.version) > 0 ? pin : newest));
};
const expectedVersion = () => newestPinnedServer().version;
const pinnedServerDigest = () => newestPinnedServer().digest;

// The size of the pinned server image for linux/amd64 as GHCR stores it: its
// config and compressed layers. Docker keeps these on the droplet beside the
// unpacked layers, so the next pull needs at least this much and in practice
// more; it is a lower bound, not the whole cost.
async function serverImageBytes() {
  const repository = "torrent-tv/server";
  const tokenResponse = await fetch(`https://ghcr.io/token?scope=repository:${repository}:pull`, { signal: AbortSignal.timeout(10_000) });
  if (!tokenResponse.ok) throw new Error(`GHCR token answered ${tokenResponse.status}`);
  const { token } = await tokenResponse.json();
  const manifest = async (reference) => {
    const response = await fetch(`https://ghcr.io/v2/${repository}/manifests/${reference}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: [
          "application/vnd.oci.image.index.v1+json",
          "application/vnd.oci.image.manifest.v1+json",
          "application/vnd.docker.distribution.manifest.list.v2+json",
          "application/vnd.docker.distribution.manifest.v2+json",
        ].join(","),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`GHCR manifest ${reference} answered ${response.status}`);
    return response.json();
  };
  let image = await manifest(pinnedServerDigest());
  if (image.manifests) {
    const amd64 = image.manifests.find((entry) => entry.platform?.os === "linux" && entry.platform?.architecture === "amd64");
    if (!amd64) throw new Error("the pinned server image has no linux/amd64 manifest");
    image = await manifest(amd64.digest);
  }
  return image.config.size + image.layers.reduce((sum, layer) => sum + layer.size, 0);
}

const mib = (bytes) => `${(bytes / 1024 ** 2).toFixed(0)} MiB`;

// What the server states about the filesystem holding its cache, which on the
// droplet also holds Docker's images (torrent-tv/meta#71). A full disk once
// stopped every release from rolling out, unnoticed. The check fails when the
// next pull of the server image would eat into the reserve the server cache keeps.
async function diskSpace() {
  const response = await get(`${SITE}/health`);
  if (!response.ok) throw new Error(`/health answered ${response.status}`);
  const { disk } = await response.json();
  if (!disk) throw new Error("/health states no disk space");
  const imageBytes = await serverImageBytes();
  const neededBytes = disk.reserveBytes + imageBytes;
  const text = `${mib(disk.freeBytes)} free; the next server image needs at least ${mib(imageBytes)} above the cache reserve of ${mib(disk.reserveBytes)}`;
  if (disk.freeBytes < neededBytes) throw new Error(`the droplet has ${text}`);
  return text;
}

const expectedRevision = () => {
  const match = /return 200 "([0-9]+)\\n";/.exec(readFileSync("nginx/revision.common", "utf8"));
  if (!match) throw new Error("nginx/revision.common states no revision");
  return match[1];
};

const checks = (before) => [
  ["static files", async () => {
    const index = await get(`${SITE}/`);
    if (!index.ok || !(await index.text()).includes('id="torrent"')) throw new Error(`/ answered ${index.status} without the page`);
    const module = await get(`${SITE}/domain/webrtc-proxy.js`);
    const type = module.headers.get("content-type") ?? "";
    if (!module.ok || !type.includes("javascript")) throw new Error(`a module answered ${module.status} as ${type}`);
  }],
  ["server version", async () => {
    const version = /version: "([^"]+)"/.exec(await (await get(`${SITE}/env.js`)).text())?.[1];
    if (version !== expectedVersion()) throw new Error(`/env.js reports ${version}, expected ${expectedVersion()}`);
  }],
  ["nginx revision", async () => {
    const revision = (await (await get(`${SITE}/_infra/revision`)).text()).trim();
    if (revision !== expectedRevision()) throw new Error(`nginx serves revision ${revision}, expected ${expectedRevision()}`);
  }],
  ["signalling WebSocket", () => holdWebSocket(`${SITE.replace(/^http/, "ws")}/ws/browser-signal`)],
  ["proxies reconnected", async () => {
    if (nothingApplied()) return console.log("doco-cd applied nothing, so proxies are not compared");
    const pool = await readPool(SITE, process.env);
    const missing = unexplained(before, pool);
    if (missing.length) throw new Error(`not reconnected yet: ${missing.map(printable).join(", ")}`);
    for (const id of before) {
      if (pool.excused.has(id) && !pool.ids.includes(id)) console.log(`proxies reconnected: ${printable(id)} left without the server closing its tunnel (cause ${pool.excused.get(id).cause}, code ${pool.excused.get(id).code}) and is not listed again; not a failure`);
    }
  }],
  ["disk space", async () => console.log(`disk: ${await diskSpace()}`)],
];

async function check(before) {
  const started = Date.now();
  const rows = [];
  for (const [name, run] of checks(before)) {
    let last = null;
    for (;;) {
      try {
        await run();
        rows.push([name, `${((Date.now() - started) / 1000).toFixed(1)} s`]);
        console.log(`ok: ${name}`);
        break;
      } catch (error) {
        last = error;
      }
      if (Date.now() - started > DEADLINE_MS) {
        console.log(`::error::${name}: ${last.message}`);
        process.exitCode = 1;
        rows.push([name, `failed: ${last.message}`]);
        break;
      }
      await sleep(RETRY_MS);
    }
  }
  const table = ["| Check | Passed after |", "|---|---|", ...rows.map(([name, time]) => `| ${name} | ${time} |`)].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Site after deployment\n\n${table}\n`);
  console.log(table);
}

async function watch(before) {
  const nginxBootstrap = process.env.NGINX_BOOTSTRAP === "true";
  const nginxUpgrade = process.env.NGINX_LIVE_UPGRADE === "true";
  let strict = false;
  try {
    const { instance } = await (await get(`${SITE}/healthz`)).json();
    strict = Boolean(instance) && instance.slot !== "solo";
  } catch {
    // silent-ok: a server that cannot say which slot it is predates the slots.
  }
  let stopping = false;
  process.on("SIGTERM", () => { stopping = true; });
  const started = Date.now();
  const samples = { total: 0, failed: 0, empty: 0, firstProblem: null, firstAt: null, lastAt: null, firstEmptyAt: null, lastEmptyAt: null };
  const missing = new Map(before.map((id) => [id, 0]));
  const excused = new Map(before.map((id) => [id, { count: 0, cause: null, code: null }]));
  while (!stopping) {
    samples.total += 1;
    try {
      const pool = await readPool(SITE, process.env);
      const now = new Set(pool.ids);
      if (now.size === 0 && unexplained(before, pool).length > 0) {
        samples.empty += 1;
        samples.firstProblem ??= `${((Date.now() - started) / 1000).toFixed(1)} s: empty list`;
        samples.firstAt ??= Date.now();
        samples.lastAt = Date.now();
        samples.firstEmptyAt ??= Date.now();
        samples.lastEmptyAt = Date.now();
      }
      for (const id of before) {
        if (now.has(id)) continue;
        if (pool.excused.has(id)) excused.set(id, { count: excused.get(id).count + 1, ...pool.excused.get(id) });
        else missing.set(id, missing.get(id) + 1);
      }
    } catch (error) {
      samples.failed += 1;
      samples.firstProblem ??= `${((Date.now() - started) / 1000).toFixed(1)} s: ${error.message}`;
      samples.firstAt ??= Date.now();
      samples.lastAt = Date.now();
    }
  }
  const idle = nothingApplied();
  const absent = [...missing.keys()].flatMap((id) => [
    missing.get(id) > 0 ? `${printable(id)} missing from ${missing.get(id)}` : null,
    excused.get(id).count > 0 ? `${printable(id)} left without the server closing its tunnel (cause ${excused.get(id).cause}, code ${excused.get(id).code}), missing from ${excused.get(id).count}` : null,
  ]).filter(Boolean);
  const problems = samples.failed > 0 || samples.empty > 0;
  const text = [
    `${samples.total} answers in ${((Date.now() - started) / 1000).toFixed(1)} s: ${samples.failed} failed, ${samples.empty} empty`,
    absent.length ? `proxies missing at times: ${absent.join(", ")}` : "every proxy connected before was listed every time",
    samples.firstProblem ? `first problem at ${samples.firstProblem}` : null,
    samples.firstAt === null ? null : `problems over ${((samples.lastAt - samples.firstAt) / 1000).toFixed(1)} s`,
    strict ? null : "the server ran alone before the deployment, so this is not a failure",
    strict && idle && problems ? "doco-cd applied nothing, so this is not a failure" : null,
    strict && nginxBootstrap && problems ? `initial nginx setup allows at most ${NGINX_RECONNECT_MS / 1000} s for the container restart and proxy reconnection` : null,
    strict && !nginxBootstrap && nginxUpgrade && samples.empty > 0 ? `nginx upgrade allows at most ${NGINX_RECONNECT_MS / 1000} s for proxy reconnection` : null
  ].filter(Boolean).join("; ");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### What a connecting page found during the deployment\n\n${text}\n`);
  const problemSpan = samples.firstAt === null ? 0 : samples.lastAt - samples.firstAt;
  const bootstrapWithinAllowance = nginxBootstrap && problems && problemSpan <= NGINX_RECONNECT_MS;
  const reconnectWithinAllowance = nginxUpgrade && samples.firstEmptyAt !== null && samples.lastEmptyAt - samples.firstEmptyAt <= NGINX_RECONNECT_MS;
  if (strict && !idle && !bootstrapWithinAllowance && (samples.failed > 0 || (samples.empty > 0 && !reconnectWithinAllowance))) {
    console.log(`::error::during the deployment: ${text}`);
    process.exitCode = 1;
  } else if (strict && problems) {
    console.log(`::warning::during the deployment: ${text}`);
  } else {
    console.log(`during the deployment: ${text}`);
  }
}

// The slots named in docker-compose.yml (`SERVER_SLOT`); none means one server
// that serves alone.
const composeSlots = () => {
  const slots = [...readFileSync("docker-compose.yml", "utf8").matchAll(/SERVER_SLOT: "([^"]+)"/g)].map(([, slot]) => slot);
  return slots.length ? slots : ["solo"];
};

async function handover() {
  const version = expectedVersion();
  const slots = composeSlots();
  const started = Date.now();
  const reports = new Map();
  let said = null;
  let last = null;
  for (;;) {
    try {
      const response = await get(`${SITE}/healthz`);
      const body = await response.json();
      if (response.ok && body.instance) {
        // A slot's report from before the new version answered says nothing
        // about the handover, which starts only when that instance runs.
        if (body.version === version && ![...reports.values()].some((report) => report.version === version)) reports.clear();
        reports.set(body.instance.slot, { version: body.version, state: body.instance.state });
      }
    } catch (error) {
      // silent-ok: a slot that is restarting does not answer; the next request reaches one that does.
      last = error.message;
    }
    const { verdict, text } = handoverVerdict(reports, slots, version);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (text !== said) {
      console.log(`${seconds} s: ${text}`);
      said = text;
    }
    if (verdict === "done") {
      const line = `the handover to ${version} ended after ${seconds} s: ${text}`;
      console.log(`ok: ${line}`);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Server handover\n\n${line}\n`);
      return;
    }
    if (verdict === "standby") {
      console.log(`::error::the slot running ${version} stands by while the other serves: ${text}`);
      process.exitCode = 1;
      return;
    }
    if ((verdict === "absent" || verdict === "unseen") && Date.now() - started > DEADLINE_MS) {
      console.log(`::error::no handover to ${version} after ${seconds} s: ${text}${last ? ` (last error: ${last})` : ""}`);
      process.exitCode = 1;
      return;
    }
    await sleep(RETRY_MS);
  }
}

const [mode, file] = process.argv.slice(2);
if (mode === "proxies") {
  process.stdout.write(`${JSON.stringify(await proxies())}\n`);
} else if (mode === "check") {
  await check(file ? JSON.parse(readFileSync(file, "utf8")) : []);
} else if (mode === "disk") {
  try {
    const text = await diskSpace();
    console.log(`ok: disk space: ${text}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Droplet disk

${text}
`);
  } catch (error) {
    console.log(`::error::disk space: ${error.message}`);
    process.exitCode = 1;
  }
} else if (mode === "watch") {
  await watch(file ? JSON.parse(readFileSync(file, "utf8")) : []);
} else if (mode === "handover") {
  await handover();
} else {
  throw new Error("usage: verify-site.mjs proxies | check [before.json] | disk | watch [before.json] | handover");
}
