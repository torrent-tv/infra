/**
 * @file `scripts/nginx-supervisor.sh` waits until nginx has written its PID file (torrent-tv/meta#588,
 * openspec change `wait-for-nginx-pid-file`), and passes a reload of the configuration on to it (openspec
 * change `pass-reload-to-nginx`).
 *
 * Each case copies the script to a scratch directory with `/usr/sbin/nginx` and `/var/run/nginx.pid`
 * replaced by paths in it. The stand-in for nginx starts a process of its own in the background, named
 * `nginx`, and returns; that process writes the PID file when the case says. A `pidof` first in `PATH`
 * answers for the argument `nginx` only and reports that process only. Docker and the real nginx are not
 * used: `test/nginx-supervisor-image.test.js` runs the script with them.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT = { timeout: 15_000 };

/**
 * The stand-in master. It appends what happens to `events`, and ends by itself after 20 s should a
 * test run be killed before its cleanup.
 */
const MASTER = `
const fs = require("node:fs");
const [dir, plan] = [process.argv[2], JSON.parse(process.argv[3])];
const pidFile = dir + "/nginx.pid";
const event = (name) => fs.appendFileSync(dir + "/events", name + "\\n");
process.title = "nginx";
process.on("SIGHUP", () => event("HUP"));
process.on("SIGQUIT", () => {
  event("QUIT");
  fs.rmSync(pidFile, { force: true });
  process.exit(0);
});
if (plan.emptyFirst) fs.writeFileSync(pidFile, "");
event("up");
if (plan.writeAfter !== undefined) {
  setTimeout(() => {
    fs.writeFileSync(pidFile, process.pid + "\\n");
    event("written");
  }, plan.writeAfter);
}
if (plan.endAfter !== undefined) setTimeout(() => process.exit(1), plan.endAfter);
setTimeout(() => process.exit(1), 20000);
`;

const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Starts the supervisor against a stand-in that follows `plan`: `emptyFirst` (the PID file exists with
 * no content when the start returns), `writeAfter` and `endAfter` (milliseconds), `writtenOnReturn` (the
 * start returns only once the number is in the file), `stalePid` (both PID files of an earlier run hold
 * this number before the start), `oldbinOnly` (with `stalePid`: only the `.oldbin` file of that run is there),
 * `sleepMark` (the script's `sleep` is a stand-in that writes a mark file when it begins and lasts 0.5 s).
 */
function supervise(t, plan) {
  const dir = mkdtempSync(path.join(tmpdir(), "ttv-nginx-supervisor-"));
  const bin = path.join(dir, "bin");
  const nginx = path.join(dir, "nginx");
  const pidFile = path.join(dir, "nginx.pid");
  const markFile = path.join(dir, "sleep-mark");
  mkdirSync(bin);
  if (plan.sleepMark) {
    writeFileSync(path.join(bin, "sleep"), `#!/bin/sh\n: > ${quote(markFile)}\n/bin/sleep 0.5\n`, { mode: 0o755 });
  }
  if (plan.stalePid !== undefined) {
    if (!plan.oldbinOnly) writeFileSync(pidFile, `${plan.stalePid}\n`);
    writeFileSync(`${pidFile}.oldbin`, `${plan.stalePid}\n`);
  }

  const source = readFileSync(path.join(INFRA, "scripts/nginx-supervisor.sh"), "utf8");
  assert.ok(source.includes("/usr/sbin/nginx") && source.includes("/var/run/nginx.pid"), "both paths are in the script");
  const script = path.join(dir, "nginx-supervisor.sh");
  writeFileSync(script, source.replaceAll("/usr/sbin/nginx", nginx).replaceAll("/var/run/nginx.pid", pidFile));

  writeFileSync(path.join(dir, "master.cjs"), MASTER);
  const start = [process.execPath, path.join(dir, "master.cjs"), dir, JSON.stringify(plan)].map(quote).join(" ");
  // `-s`: the file has content; `-e`: it exists.
  const awaited = plan.writtenOnReturn ? "-s" : plan.emptyFirst ? "-e" : undefined;
  const untilThere = awaited ? `while [ ! ${awaited} ${quote(pidFile)} ]; do sleep 0.1; done\n` : "";
  writeFileSync(
    nginx,
    `#!/bin/sh\n${start} </dev/null >/dev/null 2>&1 &\necho "$!" >${quote(path.join(dir, "stand-in"))}\n${untilThere}`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(bin, "pidof"),
    `#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = nginx ] || exit 1\npid=$(cat ${quote(path.join(dir, "stand-in"))} 2>/dev/null) || exit 1\nkill -0 "$pid" 2>/dev/null || exit 1\necho "$pid"\n`,
    { mode: 0o755 },
  );

  // A process group of its own holds the supervisor, its sleeps and the stand-in.
  const child = spawn("/bin/sh", [script], {
    detached: true,
    env: { PATH: `${bin}:${process.env.PATH}` },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const ended = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));

  t.after(async () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    await ended;
    rmSync(dir, { recursive: true, force: true });
  });

  const events = () => {
    const file = path.join(dir, "events");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  };

  return {
    child,
    ended,
    events,
    stderr: () => stderr,
    standIn: () => Number(readFileSync(path.join(dir, "stand-in"), "utf8")),
    pidFile,
    /** Waits for an event of the stand-in; the case's limit bounds the wait. */
    async seen(name) {
      while (!events().includes(name)) await sleep(20, undefined, { signal: t.signal });
    },
    /** Waits until the script has begun its stand-in `sleep`. */
    async marked() {
      while (!existsSync(markFile)) await sleep(10, undefined, { signal: t.signal });
    },
  };
}

/** The number of a process that has ended; no process has it when this returns. */
async function endedPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.on("close", resolve));
  return child.pid;
}

/** The supervisor outlives a PID file that gets its number late, and a stop then ends it with 0. */
async function assertKeepsRunningThenStops(run) {
  await run.seen("written");
  // Longer than the 1 s between two looks of the supervisor at the master.
  await sleep(1_500);
  assert.equal(run.child.exitCode, null, `the supervisor still runs: ${run.stderr()}`);
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.ended, { code: 0, signal: null }, run.stderr());
  assert.deepEqual(run.events(), ["up", "written", "QUIT"]);
}

test("the supervisor waits for a PID file that comes 1 s after the start", { ...LIMIT }, async (t) => {
  await assertKeepsRunningThenStops(supervise(t, { writeAfter: 1_000 }));
});

test("the supervisor waits for a PID file that has no content for 1 s", { ...LIMIT }, async (t) => {
  await assertKeepsRunningThenStops(supervise(t, { emptyFirst: true, writeAfter: 1_000 }));
});

test("a master that ends before it writes the PID file ends the supervisor with 1", LIMIT, async (t) => {
  const run = supervise(t, { endAfter: 500 });
  assert.deepEqual(await run.ended, { code: 1, signal: null }, run.stderr());
  assert.match(run.stderr(), /nginx master PID file is missing/);
});

test("a master that ends without a PID file, beside an .oldbin file of an earlier run, ends the supervisor with 1", LIMIT, async (t) => {
  const run = supervise(t, { endAfter: 500, stalePid: await endedPid(), oldbinOnly: true });
  assert.deepEqual(await run.ended, { code: 1, signal: null }, run.stderr());
  assert.match(run.stderr(), /nginx master PID file is missing/);
});

test("a stop during the wait reaches the master once its number is known", { ...LIMIT }, async (t) => {
  const run = supervise(t, { writeAfter: 1_000 });
  await run.seen("up");
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.ended, { code: 0, signal: null }, run.stderr());
  assert.deepEqual(run.events(), ["up", "written", "QUIT"]);
});

test("a master that ends later ends the supervisor with 1, which names it", LIMIT, async (t) => {
  const run = supervise(t, { writeAfter: 0, writtenOnReturn: true, endAfter: 1_000 });
  assert.deepEqual(await run.ended, { code: 1, signal: null }, run.stderr());
  assert.match(run.stderr(), new RegExp(`nginx master ${run.standIn()} is not running`));
});

test("the supervisor starts beside the PID files of an earlier run and waits for the new one", { ...LIMIT }, async (t) => {
  await assertKeepsRunningThenStops(supervise(t, { writeAfter: 1_000, stalePid: await endedPid() }));
});

test("a live upgrade moves the PID file aside and leaves an empty one, and the supervisor keeps running", { ...LIMIT }, async (t) => {
  const run = supervise(t, { writeAfter: 0 });
  await run.seen("written");
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
  t.after(() => other.kill("SIGKILL"));
  // Longer than the 1 s between two looks of the supervisor at the master: it then watches the master.
  await sleep(1_500);
  renameSync(run.pidFile, `${run.pidFile}.oldbin`);
  writeFileSync(run.pidFile, "");
  // Longer than the 1 s between two looks of the supervisor at the master.
  await sleep(1_500);
  assert.equal(run.child.exitCode, null, `the supervisor still runs: ${run.stderr()}`);
  writeFileSync(run.pidFile, `${other.pid}\n`);
  await sleep(1_500);
  assert.equal(run.child.exitCode, null, `the supervisor still runs with the new number: ${run.stderr()}`);
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.ended, { code: 0, signal: null }, run.stderr());
  assert.deepEqual(run.events(), ["up", "written", "QUIT"]);
});

test("a stop while the wait's sleep runs ends the supervisor with 0 and reaches the master", { ...LIMIT }, async (t) => {
  const run = supervise(t, { writeAfter: 1_000, sleepMark: true });
  await run.marked();
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.ended, { code: 0, signal: null }, run.stderr());
  assert.deepEqual(run.events(), ["up", "written", "QUIT"]);
});

/** The master got the reload once, after its number was known, the supervisor outlives it, and a stop ends it with 0. */
async function assertPassesReloadThenStops(run) {
  while (!run.events().includes("HUP") && run.child.exitCode === null && run.child.signalCode === null) await sleep(20);
  // Longer than the 1 s between two looks of the supervisor at the master.
  await sleep(1_500);
  assert.equal(run.child.signalCode, null, `the supervisor still runs: ${run.stderr()}`);
  assert.equal(run.child.exitCode, null, `the supervisor still runs: ${run.stderr()}`);
  assert.deepEqual(run.events(), ["up", "written", "HUP"]);
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.ended, { code: 0, signal: null }, run.stderr());
  assert.deepEqual(run.events(), ["up", "written", "HUP", "QUIT"]);
}

test("a HUP while the supervisor watches reaches the master once, and the supervisor keeps running", { ...LIMIT }, async (t) => {
  const run = supervise(t, { writeAfter: 0, writtenOnReturn: true });
  await run.seen("written");
  // Longer than the 1 s between two looks of the supervisor at the master: it then watches the master.
  await sleep(1_500);
  run.child.kill("SIGHUP");
  await assertPassesReloadThenStops(run);
});

test("a HUP during the wait reaches the master once its number is known", { ...LIMIT }, async (t) => {
  const run = supervise(t, { writeAfter: 1_000 });
  await run.seen("up");
  run.child.kill("SIGHUP");
  await assertPassesReloadThenStops(run);
});
