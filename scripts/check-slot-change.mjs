// Fails when one move of `production` changes both server slots, and with --serving also when the one slot
// it changes is the slot that serves.
//
//   node scripts/check-slot-change.mjs [--serving] <from>..<to>
//
// doco-cd recreates every service whose Compose config hash changed in one go, so a change of
// x-server-environment (or of x-server) stops both slots and starts both: for the seconds the new
// instances take to start no server runs (torrent-tv/meta#523). A slot changes when its hash
// (`docker compose config --hash`, the hash doco-cd's `diverged` recreate compares; it needs no Docker
// daemon) differs between the merge base of the range and its head. So the move is what `to` has
// beyond `from`, and a `to` that `from` already contains changes nothing. README "Two server slots" says
// how to change the environment in two moves.
//
// With --serving (only the deploy job; the pull request check has no route to the site) the script then
// asks `${SITE}/healthz` which slot serves, because restarting the serving slot closes its tunnels
// without a handover. It refuses only on an answer that proves the changed slot serves: with no
// conclusive answer by the deadline the move is let through with a warning, since a deploy is also the
// repair of a site that is down.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const COMPOSE_FILE = "docker-compose.yml";
const SERVICES = ["server-a", "server-b"];
// The wait for /healthz and its request are those of scripts/verify-site.mjs, which is not imported
// because it runs its mode when loaded: SITE (line 55), the deadline VERIFY_DEADLINE_MS with its
// default (line 56), the retry (line 57), and the request with `Cache-Control: no-cache`, a
// cache-busting query and its timeout (lines 82-83).
const SITE = process.env.SITE ?? "https://webauth.courses";
const DEADLINE_MS = Number(process.env.VERIFY_DEADLINE_MS ?? 120_000);
const RETRY_MS = 3_000;
const REQUEST_TIMEOUT_MS = 10_000;

const args = process.argv.slice(2);
const serving = args.includes("--serving");
const [range] = args.filter((arg) => arg !== "--serving");
const [from, to, ...extra] = (range ?? "").split("..");
if (!from || !to || extra.length > 0) throw new Error("usage: check-slot-change.mjs [--serving] <from>..<to>");

const run = (command, commandArgs) => {
  try {
    return execFileSync(command, commandArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(`${command} ${commandArgs.join(" ")} failed: ${(error.stderr ?? "").trim() || error.message}`);
  }
};

// The hash of each slot of the compose file `commit` holds, computed in `directory`, always the same
// one, so the path of the file cannot make the two hashes differ.
const hashesAt = (commit, directory) => {
  const file = path.join(directory, COMPOSE_FILE);
  writeFileSync(file, run("git", ["show", `${commit}:${COMPOSE_FILE}`]));
  const hashes = new Map(
    run("docker", ["compose", "-f", file, "config", "--hash", SERVICES.join(",")])
      .split("\n")
      .map((line) => line.split(" ")),
  );
  for (const service of SERVICES) {
    if (!hashes.get(service)) throw new Error(`docker compose config --hash printed no hash for ${service} at ${commit}`);
  }
  return hashes;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One answer of /healthz as `{ slot, state }`, or a thrown Error that says why it is no answer.
async function healthz() {
  const url = `${SITE}/healthz`;
  const response = await fetch(`${url}?verify=${Date.now()}`, { headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`healthz answered ${response.status}`);
  const body = await response.json().catch(() => {
    throw new Error("healthz answered a body that is not JSON");
  });
  if (!body?.instance) throw new Error("healthz answered no instance");
  const { slot, state } = body.instance;
  if (!["a", "b"].includes(slot)) throw new Error(`healthz answered the unknown slot ${slot} (${state})`);
  return { slot, state };
}

// "serves" when the changed slot serves, "standby" when it does not, undefined while no answer proves either.
async function whichServes(changed) {
  const slot = changed.slice("server-".length);
  const deadline = Date.now() + DEADLINE_MS;
  let last;
  for (;;) {
    try {
      const answer = await healthz();
      last = `slot ${answer.slot} ${answer.state}`;
      if (answer.slot === slot && answer.state === "serving") return { verdict: "serves", last };
      if ((answer.slot === slot && answer.state === "standby") || (answer.slot !== slot && answer.state === "serving")) return { verdict: "standby", last };
    } catch (error) {
      last = `${error.message}${error.cause ? ` (${error.cause.code ?? error.cause.message})` : ""}`;
    }
    if (Date.now() >= deadline) return { verdict: undefined, last };
    await sleep(RETRY_MS);
  }
}

async function main() {
  console.log(`docker compose ${run("docker", ["compose", "version", "--short"])}`);
  const base = run("git", ["merge-base", from, to]);
  if (!run("git", ["ls-tree", "--name-only", base, "--", COMPOSE_FILE])) {
    console.log(`${COMPOSE_FILE} does not exist at ${base}: nothing is compared`);
    return;
  }
  const directory = mkdtempSync(path.join(tmpdir(), "slot-change-"));
  let before;
  let after;
  try {
    before = hashesAt(base, directory);
    after = hashesAt(to, directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const changed = SERVICES.filter((service) => before.get(service) !== after.get(service));
  if (changed.length === SERVICES.length) {
    console.log(`::error file=${COMPOSE_FILE}::${SERVICES.join(" and ")} both change between ${base} and ${to}: doco-cd then recreates both at once and the site is left without a server (torrent-tv/meta#523). Change them in two moves, the slot that stands by first (README, "Two server slots")`);
    process.exitCode = 1;
    return;
  }
  if (changed.length === 0) {
    console.log(`no server slot changes between ${base} and ${to}`);
    return;
  }
  const [slot] = changed;
  console.log(`${slot} changes between ${base} and ${to}`);
  if (!serving) return;
  const { verdict, last } = await whichServes(slot);
  if (verdict === "serves") {
    console.log(`::error file=${COMPOSE_FILE}::this move changes ${slot}, which serves now (${last}): doco-cd would restart it without a handover. Change the slot that stands by first (README, "Changing the servers' environment")`);
    process.exitCode = 1;
  } else if (verdict === "standby") {
    console.log(`${slot} stands by (${last})`);
  } else {
    console.log(`::warning::could not tell which slot serves within ${DEADLINE_MS} ms (last answer: ${last}); the move that changes ${slot} was let through`);
  }
}

try {
  await main();
} catch (error) {
  console.log(`::error::${error.message}`);
  process.exitCode = 1;
}
