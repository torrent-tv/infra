/**
 * @file `scripts/check-slot-change.mjs` refuses a deployment that changes both server slots, and with
 * `--serving` one that changes the slot that serves (torrent-tv/meta#523, openspec change
 * `one-server-slot-per-deployment`: AC-1 to AC-13).
 * Infra has no test runner of its own; these cases use `node:test` on the Node of `.node-version`.
 *
 * Each case builds its own scratch git repository in a temporary directory: a `docker-compose.yml`
 * with the two services `server-a` and `server-b`, an anchor for the shared `x-server` and
 * `x-server-environment`, and commits that change one kind of thing each. The script runs with
 * `DOCKER_HOST` pointing at a socket that does not exist, so the cases also show that
 * `docker compose config --hash` needs no daemon. Where the incident of 2026-12-16 is read from the
 * real history of this repository (35565b7, 5c5b9b9), the case is skipped when the clone does not
 * hold the commit; a scratch case with the same shape runs anyway.
 *
 * The `--serving` cases start a stub HTTP server on 127.0.0.1 (a port the system picks) that plays
 * `GET /healthz`, run the script with `SITE=http://127.0.0.1:<port>`, and read the stub's own list of
 * requests after the script has exited. `SITE` is set in every run, so nothing leaves the loopback
 * interface. `VERIFY_DEADLINE_MS=1` (any value the first answer outlasts; AC-11 says "small") ends the wait of a case that has no conclusive answer; a case that
 * must see the deadline pass without waiting for it moves the script's `Date.now` forward with a preload.
 * No torrent is involved.
 *
 * The cases of AC-6, AC-7 and AC-13 read `main.yml`, `check.sh`, README.md and AGENTS.md as text
 * (no YAML library, as `test/check-yq-install.test.js` does).
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(INFRA, "scripts/check-slot-change.mjs");
const CHECK_SH = path.join(INFRA, "scripts/check.sh");
// The runner's backstop for one case, the value of `test/verify-site-watch.test.js`; a case never waits for it.
const CASE_TIMEOUT_MS = 60_000;
// A script that has not ended by then is killed, so the case fails with its output before the backstop.
const SCRIPT_TIMEOUT_MS = CASE_TIMEOUT_MS / 2;
// The default deadline of `--serving` is 120 s (`verify-site.mjs` line 56, `VERIFY_DEADLINE_MS`); this is past it.
const PAST_DEFAULT_DEADLINE_MS = 120_001;
const ERROR_PREFIX = "::error file=docker-compose.yml::";
const NO_CHANGE = "no server slot changes";
const NO_DAEMON = "unix:///nonexistent";
const UNKNOWN_SHA = "1234567890abcdef1234567890abcdef12345678";
const ZERO_SHA = "0".repeat(40);
const INCIDENT = "35565b7";
const RELEASE = "5c5b9b9";
const SLOTS = ["a", "b"];
const other = (slot) => (slot === "a" ? "b" : "a");

const root = mkdtempSync(path.join(tmpdir(), "ttv-slot-change-"));
after(() => rmSync(root, { recursive: true, force: true }));

const sourceOf = (file) => readFileSync(path.join(INFRA, file), "utf8");
const linesOf = (output) => output.split("\n");
const lineStarting = (output, prefix) => linesOf(output).find((line) => line.startsWith(prefix));

let caseNumber = 0;
const newDirectory = (what) => {
  caseNumber += 1;
  const dir = path.join(root, `${what}-${caseNumber}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

// ---------------------------------------------------------------------------------------------
// Scratch git repositories

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "scratch",
  GIT_AUTHOR_EMAIL: "scratch@example.invalid",
  GIT_COMMITTER_NAME: "scratch",
  GIT_COMMITTER_EMAIL: "scratch@example.invalid",
};

function git(dir, ...args) {
  const result = spawnSync("git", args, { cwd: dir, env: { PATH: process.env.PATH, HOME: root, ...GIT_ENV }, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

function repository() {
  const dir = newDirectory("repo");
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

/** Writes `files` (name to content), commits everything and returns the new commit. */
function commit(dir, message, files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

const yamlMap = (indent, entries) => Object.entries(entries).map(([key, value]) => `${" ".repeat(indent)}${key}: "${value}"\n`).join("");

/**
 * A compose file in the shape of the real one. `shared` goes to `x-server-environment`, `ownA` and `ownB`
 * to the slot's own `environment` after the merge; `stopGrace` is in `x-server`; `dependsOn` adds
 * a `depends_on` entry to both slots; `comment` is a comment line; `nginxImage` is the nginx service's tag.
 */
function compose({ shared = {}, ownA = {}, ownB = {}, imageA = 1, imageB = 1, stopGrace = "10s", dependsOn = false, comment = "", nginxImage = 1 } = {}) {
  const depends = dependsOn ? "    depends_on: [helper]\n" : "";
  return [
    comment ? `# ${comment}\n` : "",
    "name: scratch\n",
    "x-server: &server\n  restart: unless-stopped\n",
    `  stop_grace_period: ${stopGrace}\n`,
    "x-server-environment: &server-environment\n",
    '  PORT: "8080"\n',
    yamlMap(2, shared),
    "services:\n",
    "  server-a:\n    <<: *server\n",
    `    image: example.invalid/server-a:${imageA}\n`,
    depends,
    "    environment:\n      <<: *server-environment\n",
    '      SERVER_SLOT: "a"\n',
    yamlMap(6, ownA),
    "  server-b:\n    <<: *server\n",
    `    image: example.invalid/server-b:${imageB}\n`,
    depends,
    "    environment:\n      <<: *server-environment\n",
    '      SERVER_SLOT: "b"\n',
    yamlMap(6, ownB),
    "  helper:\n    image: example.invalid/helper:1\n",
    `  nginx:\n    image: example.invalid/nginx:${nginxImage}\n`,
    "    volumes:\n      - ./nginx:/etc/nginx/conf.d:ro\n",
  ].join("");
}

/** A repository whose two commits differ as `changed` says (compose options of the second commit). */
function twoCommits(changed, { base = {}, extraFiles = {} } = {}) {
  const dir = repository();
  const from = commit(dir, "base", { "docker-compose.yml": compose(base), "nginx/default.conf": "server {}\n", "README.md": "scratch\n" });
  const to = commit(dir, "change", { "docker-compose.yml": compose({ ...base, ...changed }), ...extraFiles });
  return { dir, from, to, range: `${from}..${to}` };
}

const ONE_SLOT = {
  a: { ownA: { FEATURE: "on" } },
  b: { ownB: { FEATURE: "on" } },
};
const BOTH_SLOTS = { shared: { FEATURE: "on" } };
const NO_SLOT = { comment: "a comment changes no hash" };

// ---------------------------------------------------------------------------------------------
// Running the script

/** A loopback port nothing listens on, so a run that forgets `SITE` never reaches the real site. */
const DEAD_SITE = await new Promise((resolve) => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(`http://127.0.0.1:${port}`));
  });
});

const environment = (extra = {}) => ({ PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: NO_DAEMON, SITE: DEAD_SITE, ...GIT_ENV, ...extra });

/** Runs a command and collects stdout and stderr in the order they arrive. */
function run(command, args, { cwd, env, signalWhen } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, timeout: SCRIPT_TIMEOUT_MS, killSignal: "SIGKILL" });
    let output = "";
    const take = (chunk) => {
      output += chunk;
    };
    child.stdout.setEncoding("utf8").on("data", take);
    child.stderr.setEncoding("utf8").on("data", take);
    signalWhen?.(child);
    child.on("close", (status) => resolve({ status, output }));
  });
}

const runScript = (dir, args, extraEnv = {}, options = {}) => run(process.execPath, [SCRIPT, ...args], { cwd: dir, env: environment(extraEnv), ...options });
const runCheck = (dir, args, extraEnv = {}) => run("/bin/bash", [path.join(dir, "scripts/check.sh"), ...args], { cwd: dir, env: environment(extraEnv) });

/** The scripts under test copied into a scratch repository, untracked, so `check.sh` finds them beside itself. */
function withScripts(dir) {
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  copyFileSync(CHECK_SH, path.join(dir, "scripts/check.sh"));
  if (existsSync(SCRIPT)) copyFileSync(SCRIPT, path.join(dir, "scripts/check-slot-change.mjs"));
  return dir;
}

/** A PATH that finds `docker` as the shell script `body` first. */
function fakeDocker(body) {
  const bin = newDirectory("fake-docker");
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}

const DOCKER_FAILS = 'echo "docker: simulated failure" >&2\nexit 1';
const CONFIG_FAILS = 'if [ "$1 $2 $3" = "compose version --short" ]; then echo 5.8.1; exit 0; fi\necho "docker: simulated failure of config" >&2\nexit 1';

const hasCommit = (sha) => spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: INFRA, env: environment() }).status === 0;
const missingHistory = (sha) => (hasCommit(sha) ? false : `${sha} is not in this clone; the scratch case of the same shape covers it`);
const composeVersion = () => spawnSync("docker", ["compose", "version", "--short"], { env: environment(), encoding: "utf8" }).stdout.trim();

/** Entries left in a scratch TMPDIR after a run. */
function leftInTmp(tmp) {
  return readdirSync(tmp);
}

// ---------------------------------------------------------------------------------------------
// AC-1: the incident is refused

describe("AC-1: the incident is refused", { concurrency: true }, () => {
  test("a move that changes the shared environment is refused, naming both slots", { timeout: CASE_TIMEOUT_MS, todo: "AC-1" }, async () => {
    const { dir, range } = twoCommits(BOTH_SLOTS, { extraFiles: { "README.md": "scratch, edited\n", "docker-compose.local.yml": "services: {}\n" } });
    const { status, output } = await runScript(dir, [range]);
    assert.equal(status, 1, output);
    const error = lineStarting(output, ERROR_PREFIX);
    assert.ok(error, `an ::error line for docker-compose.yml: ${output}`);
    assert.ok(error.includes("server-a") && error.includes("server-b"), `the error names both slots: ${error}`);
  });

  test(`${INCIDENT}, the commit of the 2026-12-16 incident, is refused, naming both slots`, { timeout: CASE_TIMEOUT_MS, todo: "AC-1", skip: missingHistory(INCIDENT) }, async () => {
    const { status, output } = await runScript(INFRA, [`${INCIDENT}^..${INCIDENT}`]);
    assert.equal(status, 1, output);
    const error = lineStarting(output, ERROR_PREFIX);
    assert.ok(error, `an ::error line for docker-compose.yml: ${output}`);
    assert.ok(error.includes("server-a") && error.includes("server-b"), `the error names both slots: ${error}`);
  });

  test("the refusal says that doco-cd then recreates both slots at once and where the two-step way is written", { timeout: CASE_TIMEOUT_MS, todo: "AC-1" }, async () => {
    const { dir, range } = twoCommits(BOTH_SLOTS);
    const { status, output } = await runScript(dir, [range]);
    assert.equal(status, 1, output);
    const error = lineStarting(output, ERROR_PREFIX) ?? "";
    assert.match(error, /doco-cd/, error);
    assert.match(error, /\bboth\b/i, error);
    assert.match(error, /README/, `the error points to the README: ${error}`);
  });

  test("the first line of the output is the Compose version that computed the hashes", { timeout: CASE_TIMEOUT_MS, todo: "AC-1" }, async () => {
    const { dir, range } = twoCommits(BOTH_SLOTS);
    const version = composeVersion();
    assert.notEqual(version, "", "docker compose is installed");
    const { output } = await runScript(dir, [range]);
    assert.ok(linesOf(output)[0].includes(version), `the first line holds ${version}: ${output}`);
  });
});

// ---------------------------------------------------------------------------------------------
// AC-2: one slot passes

describe("AC-2: a move that changes one slot passes", { concurrency: true }, () => {
  test(`${RELEASE}, a server release, passes and says which slot changed`, { timeout: CASE_TIMEOUT_MS, todo: "AC-2", skip: missingHistory(RELEASE) }, async () => {
    const { status, output } = await runScript(INFRA, [`${RELEASE}^..${RELEASE}`]);
    assert.equal(status, 0, output);
    assert.equal(lineStarting(output, "::error"), undefined, output);
    const named = ["server-a", "server-b"].filter((name) => output.includes(name));
    assert.equal(named.length, 1, `exactly one slot is named: ${output}`);
  });

  for (const [slot, what, changed] of [
    ["a", "a key added to server-a's own environment", ONE_SLOT.a],
    ["b", "a key added to server-b's own environment", ONE_SLOT.b],
    ["a", "the image of server-a", { imageA: 2 }],
    ["b", "the image of server-b", { imageB: 2 }],
  ]) {
    test(`${what} passes and the output names server-${slot}`, { timeout: CASE_TIMEOUT_MS, todo: "AC-2" }, async () => {
      const { dir, range } = twoCommits(changed);
      const { status, output } = await runScript(dir, [range]);
      assert.equal(status, 0, output);
      assert.equal(lineStarting(output, "::error"), undefined, output);
      assert.ok(output.includes(`server-${slot}`), `the output names server-${slot}: ${output}`);
      assert.ok(!output.includes(`server-${other(slot)}`), `the output does not name server-${other(slot)}: ${output}`);
    });
  }

  test("a key added to x-server-environment is refused, naming both slots", { timeout: CASE_TIMEOUT_MS, todo: "AC-2" }, async () => {
    const { dir, range } = twoCommits(BOTH_SLOTS);
    const { status, output } = await runScript(dir, [range]);
    assert.equal(status, 1, output);
    const error = lineStarting(output, ERROR_PREFIX) ?? "";
    assert.ok(error.includes("server-a") && error.includes("server-b"), `the error names both slots: ${output}`);
  });

  test("the temporary directory of a passing run is removed", { timeout: CASE_TIMEOUT_MS, todo: "AC-2" }, async () => {
    const { dir, range } = twoCommits(ONE_SLOT.a);
    const tmp = newDirectory("tmp");
    const { status, output } = await runScript(dir, [range], { TMPDIR: tmp });
    assert.equal(status, 0, output);
    assert.ok(output.includes("server-a"), `the run got as far as naming the slot: ${output}`);
    assert.deepEqual(leftInTmp(tmp), []);
  });

  test("the temporary directory of a refusing run is removed", { timeout: CASE_TIMEOUT_MS, todo: "AC-2" }, async () => {
    const { dir, range } = twoCommits(BOTH_SLOTS);
    const tmp = newDirectory("tmp");
    const { status, output } = await runScript(dir, [range], { TMPDIR: tmp });
    assert.equal(status, 1, output);
    assert.ok(lineStarting(output, ERROR_PREFIX), `the run got as far as refusing: ${output}`);
    assert.deepEqual(leftInTmp(tmp), []);
  });
});

// ---------------------------------------------------------------------------------------------
// AC-3: it follows doco-cd's hash

describe("AC-3: it follows the hash doco-cd's recreate rests on", { concurrency: true }, () => {
  for (const [what, changed, extraFiles] of [
    ["a comment", NO_SLOT, {}],
    ["a depends_on entry in both slots", { dependsOn: true }, {}],
    ["a file under nginx/", {}, { "nginx/default.conf": "server { listen 80; }\n", "nginx/revision.common": 'return 200 "2\\n";\n' }],
    ["the image of the nginx service", { nginxImage: 2 }, {}],
  ]) {
    test(`${what} changes no slot: exit 0 and "${NO_CHANGE}"`, { timeout: CASE_TIMEOUT_MS, todo: "AC-3" }, async () => {
      const { dir, range } = twoCommits(changed, { extraFiles });
      const { status, output } = await runScript(dir, [range]);
      assert.equal(status, 0, output);
      assert.ok(output.includes(NO_CHANGE), `the output says "${NO_CHANGE}": ${output}`);
      assert.equal(lineStarting(output, "::error"), undefined, output);
    });
  }

  for (const [what, changed] of [
    ["stop_grace_period in x-server", { stopGrace: "30s" }],
    ["the images of both slots", { imageA: 2, imageB: 2 }],
  ]) {
    test(`an edit of ${what} is refused, naming both slots`, { timeout: CASE_TIMEOUT_MS, todo: "AC-3" }, async () => {
      const { dir, range } = twoCommits(changed);
      const { status, output } = await runScript(dir, [range]);
      assert.equal(status, 1, output);
      const error = lineStarting(output, ERROR_PREFIX) ?? "";
      assert.ok(error.includes("server-a") && error.includes("server-b"), `the error names both slots: ${output}`);
    });
  }

  test("moving a key from one slot's own environment into x-server-environment changes the other slot only", { timeout: CASE_TIMEOUT_MS, todo: "AC-3" }, async () => {
    const { dir, range } = twoCommits({ shared: { FEATURE: "on" }, ownB: {} }, { base: { ownB: { FEATURE: "on" } } });
    const { status, output } = await runScript(dir, [range]);
    assert.equal(status, 0, output);
    assert.ok(output.includes("server-a"), `the slot whose merged environment gains the key is named: ${output}`);
    assert.ok(!output.includes("server-b"), `the slot whose merged environment is the same is not named: ${output}`);
  });
});

// ---------------------------------------------------------------------------------------------
// AC-4: the merge base

describe("AC-4: the move is what the head has beyond the merge base", { concurrency: true }, () => {
  test("a range whose head the base already contains changes no slot", { timeout: CASE_TIMEOUT_MS, todo: "AC-4" }, async () => {
    const { dir, from, to } = twoCommits(BOTH_SLOTS);
    const { status, output } = await runScript(dir, [`${to}..${from}`]);
    assert.equal(status, 0, output);
    assert.ok(output.includes(NO_CHANGE), `the output says "${NO_CHANGE}": ${output}`);
  });

  /** main moves on with `mainChange`; the branch, cut from the first commit, changes `branchChange`. */
  function behindMain(mainChange, branchChange) {
    const dir = repository();
    const fork = commit(dir, "base", { "docker-compose.yml": compose() });
    git(dir, "switch", "-q", "-c", "branch");
    const branch = commit(dir, "branch", { "docker-compose.yml": compose(branchChange) });
    git(dir, "switch", "-q", "main");
    const main = commit(dir, "main", { "docker-compose.yml": compose(mainChange) });
    return { dir, fork, main, branch };
  }

  test("a branch behind main whose own change touches one slot passes, though main changed both", { timeout: CASE_TIMEOUT_MS, todo: "AC-4" }, async () => {
    const { dir, main, branch } = behindMain(BOTH_SLOTS, ONE_SLOT.a);
    const { status, output } = await runScript(dir, [`${main}..${branch}`]);
    assert.equal(status, 0, output);
    assert.ok(output.includes("server-a"), `the slot the branch changes is named: ${output}`);
  });

  test("a branch behind main whose own change touches both slots is refused, though main changed one", { timeout: CASE_TIMEOUT_MS, todo: "AC-4" }, async () => {
    const { dir, main, branch } = behindMain(ONE_SLOT.b, BOTH_SLOTS);
    const { status, output } = await runScript(dir, [`${main}..${branch}`]);
    assert.equal(status, 1, output);
    assert.ok(lineStarting(output, ERROR_PREFIX), output);
  });

  test("a base that has no docker-compose.yml compares nothing and passes", { timeout: CASE_TIMEOUT_MS, todo: "AC-4" }, async () => {
    const dir = repository();
    const from = commit(dir, "first", { "README.md": "scratch\n" });
    const to = commit(dir, "compose", { "docker-compose.yml": compose(BOTH_SLOTS) });
    const { status, output } = await runScript(dir, [`${from}..${to}`]);
    assert.equal(status, 0, output);
    assert.match(output, /nothing is compared/i, output);
    assert.equal(lineStarting(output, "::error"), undefined, output);
  });
});

// ---------------------------------------------------------------------------------------------
// AC-5: no silent pass

describe("AC-5: no silent pass", { concurrency: true }, () => {
  test("the script fails on a range whose commits do not exist and names it", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
    const { dir } = twoCommits(NO_SLOT);
    const { status, output } = await runScript(dir, [`${UNKNOWN_SHA}..HEAD`]);
    assert.notEqual(status, 0, output);
    assert.ok(output.includes(UNKNOWN_SHA), `the error names the commit: ${output}`);
    assert.doesNotMatch(output, /no server slot changes|nothing is compared/i, output);
  });

  test("the script fails with docker's own message when docker fails", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
    const { dir, range } = twoCommits(ONE_SLOT.a);
    const { status, output } = await runScript(dir, [range], { PATH: fakeDocker(DOCKER_FAILS) });
    assert.notEqual(status, 0, output);
    assert.ok(output.includes("docker: simulated failure"), `docker's message is shown: ${output}`);
    assert.doesNotMatch(output, /no server slot changes/, output);
  });

  test("the script fails with docker's own message when only config --hash fails", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
    const { dir, range } = twoCommits(NO_SLOT);
    const { status, output } = await runScript(dir, [range], { PATH: fakeDocker(CONFIG_FAILS) });
    assert.notEqual(status, 0, output);
    assert.ok(output.includes("docker: simulated failure of config"), `docker's message is shown: ${output}`);
    assert.doesNotMatch(output, /no server slot changes/, output);
  });

  for (const [what, base] of [
    ["an all-zero base", ZERO_SHA],
    ["an unknown base", UNKNOWN_SHA],
    ["an empty base", ""],
  ]) {
    test(`check.sh slot-change with ${what} exits 0 with one skip line and never runs docker`, { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
      const { dir } = twoCommits(BOTH_SLOTS);
      withScripts(dir);
      const { status, output } = await runCheck(dir, ["slot-change", base, "HEAD"], { PATH: fakeDocker(DOCKER_FAILS) });
      assert.equal(status, 0, output);
      const printed = linesOf(output).filter((line) => line.trim() !== "");
      assert.equal(printed.length, 1, `one line: ${output}`);
      assert.match(printed[0], /skip/i, printed[0]);
    });
  }

  test("check.sh slot-change fails when docker fails and does not print a pass", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
    const { dir, from } = twoCommits(ONE_SLOT.a);
    withScripts(dir);
    const { status, output } = await runCheck(dir, ["slot-change", from, "HEAD"], { PATH: fakeDocker(DOCKER_FAILS) });
    assert.notEqual(status, 0, output);
    assert.ok(output.includes("docker: simulated failure"), `docker's message is shown: ${output}`);
    assert.doesNotMatch(output, /no server slot changes|skip/i, output);
  });

  test("check.sh slot-change refuses a base..HEAD that changes both slots", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
    const { dir, from } = twoCommits(BOTH_SLOTS);
    withScripts(dir);
    const { status, output } = await runCheck(dir, ["slot-change", from, "HEAD"]);
    assert.equal(status, 1, output);
    assert.ok(lineStarting(output, ERROR_PREFIX), output);
  });

  test("check.sh slot-change compares the base with the head it is given, not with HEAD", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
    const dir = repository();
    const first = commit(dir, "base", { "docker-compose.yml": compose() });
    const second = commit(dir, "one slot", { "docker-compose.yml": compose(ONE_SLOT.a) });
    commit(dir, "both slots", { "docker-compose.yml": compose({ ...ONE_SLOT.a, ...BOTH_SLOTS }) });
    withScripts(dir);
    const { status, output } = await runCheck(dir, ["slot-change", first, second]);
    assert.equal(status, 0, output);
    assert.ok(output.includes("server-a"), output);
    assert.equal(lineStarting(output, "::error"), undefined, output);
  });

  test("check.sh slot-change compares the base with HEAD when no head is given", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
    const { dir, from } = twoCommits(BOTH_SLOTS);
    withScripts(dir);
    const { status, output } = await runCheck(dir, ["slot-change", from]);
    assert.equal(status, 1, output);
    assert.ok(lineStarting(output, ERROR_PREFIX), output);
  });

  test("check.sh slot-change passes a base..HEAD that changes one slot and names it", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, async () => {
    const { dir, from } = twoCommits(ONE_SLOT.b);
    withScripts(dir);
    const { status, output } = await runCheck(dir, ["slot-change", from, "HEAD"]);
    assert.equal(status, 0, output);
    assert.ok(output.includes("server-b"), output);
  });

  test("check.sh lists slot-change in its usage line and in its header", { timeout: CASE_TIMEOUT_MS, todo: "AC-5" }, () => {
    const result = spawnSync("/bin/bash", [CHECK_SH, "no-such-subcommand"], { cwd: INFRA, env: environment(), encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /\bslot-change <base/);
    const header = sourceOf("scripts/check.sh").split("\nset -euo pipefail")[0];
    assert.match(header, /^#\s+bash scripts\/check\.sh slot-change <base/m, "the header list has the subcommand");
  });

  test("check.sh all does not run slot-change: it needs a base commit", { timeout: CASE_TIMEOUT_MS, todo: "AC-8" }, () => {
    const all = sourceOf("scripts/check.sh").split("\n").find((line) => /^\s*all\)/.test(line));
    assert.ok(all, "the `all)` branch of check.sh");
    assert.doesNotMatch(all, /slot/);
  });
});

// ---------------------------------------------------------------------------------------------
// The stub of GET /healthz

/**
 * A server on 127.0.0.1 that answers `GET /healthz` with the next of `answers` (the last one repeats):
 * `{ status = 200, body, type }`, a body that is an object being sent as JSON. `requests` lists
 * every request except the case's own `/flush`; `seen(count)` resolves once it holds `count` of them.
 */
async function startStub(answers = []) {
  const requests = [];
  const waiters = [];
  const server = createServer((request, response) => {
    if (request.url === "/flush") return response.end("flushed");
    requests.push({ url: request.url, headers: request.headers });
    for (const waiter of waiters.filter((entry) => requests.length >= entry.count)) waiter.resolve();
    const answer = answers.length ? answers[Math.min(requests.length - 1, answers.length - 1)] : { status: 404, body: "not found" };
    const body = typeof answer.body === "object" ? JSON.stringify(answer.body) : (answer.body ?? "");
    response.writeHead(answer.status ?? 200, { "content-type": answer.type ?? (typeof answer.body === "object" ? "application/json" : "text/plain") });
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    requests,
    seen: (count) => new Promise((resolve) => (requests.length >= count ? resolve() : waiters.push({ count, resolve }))),
    /** Called after the script exited: a request the script sent has been handled once this round trip is. */
    settled: async () => {
      await (await fetch(`${url}/flush`)).text();
      return requests;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const healthz = (slot, state) => ({ body: { version: "0.0.0", instance: { slot, state } } });

/** Runs `--serving` on `range` of `dir` against a stub that gives `answers`; returns the result and the stub's requests. */
async function servingRun({ dir, range, answers, args = ["--serving"], env = {}, options }) {
  const stub = await startStub(answers);
  try {
    const result = await runScript(dir, [...args, range], { SITE: stub.url, ...env }, options);
    return { ...result, requests: await stub.settled(), stub };
  } finally {
    await stub.close();
  }
}

const DEADLINE_SMALL = { VERIFY_DEADLINE_MS: "1" };

// ---------------------------------------------------------------------------------------------
// AC-9: a changed slot that serves is refused

describe("AC-9: a changed slot that serves is refused", { concurrency: true }, () => {
  for (const slot of SLOTS) {
    test(`with server-${slot} changed and slot ${slot} serving, --serving exits 1 and names server-${slot} and that it serves`, { timeout: CASE_TIMEOUT_MS, todo: "AC-9" }, async () => {
      const { dir, range } = twoCommits(ONE_SLOT[slot]);
      const { status, output, requests } = await servingRun({ dir, range, answers: [healthz(slot, "serving")] });
      assert.equal(status, 1, output);
      const error = lineStarting(output, ERROR_PREFIX) ?? "";
      assert.ok(error.includes(`server-${slot}`), `an ::error line for docker-compose.yml names server-${slot}: ${output}`);
      assert.match(error, /\bserv(es|ing)\b/, `the error says it serves: ${error}`);
      assert.ok(requests.length >= 1, "the script asked /healthz");
    });
  }

  test("the script asks /healthz with Cache-Control: no-cache and a cache-busting query", { timeout: CASE_TIMEOUT_MS, todo: "AC-9" }, async () => {
    const { dir, range } = twoCommits(ONE_SLOT.b);
    const { requests } = await servingRun({ dir, range, answers: [healthz("b", "serving")] });
    assert.ok(requests.length >= 1, "the script asked");
    const [request] = requests;
    const url = new URL(request.url, "http://127.0.0.1");
    assert.equal(url.pathname, "/healthz");
    assert.notEqual(url.search, "", `the query busts caches: ${request.url}`);
    assert.equal(request.headers["cache-control"], "no-cache");
  });

  test("an answer that is not conclusive is followed by another request until one is", { timeout: CASE_TIMEOUT_MS, todo: "AC-9" }, async () => {
    const { dir, range } = twoCommits(ONE_SLOT.a);
    const { status, output, requests } = await servingRun({ dir, range, answers: [healthz("b", "standby"), healthz("a", "serving")] });
    assert.equal(status, 1, output);
    assert.ok(lineStarting(output, "::error")?.includes("server-a"), output);
    assert.equal(requests.length, 2, "it asked again after the first answer and stopped at the conclusive one");
  });
});

// ---------------------------------------------------------------------------------------------
// AC-10: a changed slot that stands by passes

describe("AC-10: a changed slot that stands by passes", { concurrency: true }, () => {
  for (const slot of SLOTS) {
    for (const [what, answer] of [
      [`slot ${other(slot)} serving`, healthz(other(slot), "serving")],
      [`slot ${slot} standing by`, healthz(slot, "standby")],
    ]) {
      test(`with server-${slot} changed and ${what}, --serving exits 0 without a warning`, { timeout: CASE_TIMEOUT_MS, todo: "AC-10" }, async () => {
        const { dir, range } = twoCommits(ONE_SLOT[slot]);
        const { status, output, requests } = await servingRun({ dir, range, answers: [answer] });
        assert.equal(status, 0, output);
        assert.equal(lineStarting(output, "::error"), undefined, output);
        assert.equal(lineStarting(output, "::warning"), undefined, `a conclusive answer is no warning: ${output}`);
        assert.equal(requests.length, 1, "one answer was conclusive");
      });
    }
  }

  test("an answer that is not conclusive is followed by another request, and a standby answer then passes", { timeout: CASE_TIMEOUT_MS, todo: "AC-10" }, async () => {
    const { dir, range } = twoCommits(ONE_SLOT.a);
    const { status, output, requests } = await servingRun({ dir, range, answers: [{ status: 503, body: "unavailable" }, healthz("a", "standby")] });
    assert.equal(status, 0, output);
    assert.equal(lineStarting(output, "::warning"), undefined, output);
    assert.equal(requests.length, 2);
  });
});

// ---------------------------------------------------------------------------------------------
// AC-11: it refuses only on evidence

describe("AC-11: with no conclusive answer the move is let through with a warning", { concurrency: true }, () => {
  const PHRASES = [/could not tell which slot serves/, /let through/];

  const inconclusive = [
    ["a 503 answer", [{ status: 503, body: "unavailable" }], /503/],
    ["a 503 answer whose body says the changed slot serves", [{ status: 503, body: { instance: { slot: "a", state: "serving" } } }], /503/],
    ["an answer that is not JSON", [{ body: "<html>gateway page</html>", type: "text/html" }], /json|gateway page/i],
    ["an answer without instance", [{ body: { version: "0.0.0", note: "bare-answer" } }], /instance|bare-answer/i],
    ["the other slot standing by", [healthz("b", "standby")], /standby/],
    ["the other slot starting", [healthz("b", "starting")], /starting/],
    ["the changed slot starting", [healthz("a", "starting")], /starting/],
    ["the changed slot taking over", [healthz("a", "taking-over")], /taking-over/],
    ["the changed slot handing over", [healthz("a", "handing-over")], /handing-over/],
    ["the changed slot draining", [healthz("a", "draining")], /draining/],
    ["a slot that is neither a nor b", [healthz("c", "serving")], /\bc\b|unknown/i],
  ];

  for (const [what, answers, trace] of inconclusive) {
    test(`with server-a changed and ${what}, the deadline lets the move through with a warning`, { timeout: CASE_TIMEOUT_MS, todo: "AC-11" }, async () => {
      const { dir, range } = twoCommits(ONE_SLOT.a);
      const { status, output, requests } = await servingRun({ dir, range, answers, env: DEADLINE_SMALL });
      assert.equal(status, 0, output);
      assert.equal(lineStarting(output, "::error"), undefined, `no evidence, no refusal: ${output}`);
      const warning = lineStarting(output, "::warning::");
      assert.ok(warning, `a ::warning:: line: ${output}`);
      for (const phrase of PHRASES) assert.match(warning, phrase, warning);
      assert.match(warning, trace, `the warning holds the last answer: ${warning}`);
      assert.ok(requests.length >= 1, "the script asked before it gave up");
    });
  }

  test("with server-a changed and nothing listening, the deadline lets the move through with the error", { timeout: CASE_TIMEOUT_MS, todo: "AC-11" }, async () => {
    const { dir, range } = twoCommits(ONE_SLOT.a);
    const { status, output } = await runScript(dir, ["--serving", range], { SITE: DEAD_SITE, ...DEADLINE_SMALL });
    assert.equal(status, 0, output);
    const warning = lineStarting(output, "::warning::");
    assert.ok(warning, `a ::warning:: line: ${output}`);
    for (const phrase of PHRASES) assert.match(warning, phrase, warning);
    assert.match(warning, /fetch failed|ECONNREFUSED|refused/i, `the warning holds the error: ${warning}`);
  });

  test("the warning holds the last answer, not the first", { timeout: CASE_TIMEOUT_MS, todo: "AC-11" }, async () => {
    // Once the stub has answered twice the script's Date.now moves past the default deadline, so the
    // run ends at its next look at the clock, with whatever answered last.
    const { dir, range } = twoCommits(ONE_SLOT.a);
    const clock = `data:text/javascript,${encodeURIComponent(`let skew = 0; const real = Date.now; Date.now = () => real() + skew; process.on("SIGUSR2", () => { skew += ${PAST_DEFAULT_DEADLINE_MS}; });`)}`;
    const stub = await startStub([{ status: 503, body: "unavailable" }, healthz("b", "standby")]);
    try {
      const finished = run(process.execPath, ["--import", clock, SCRIPT, "--serving", range], {
        cwd: dir,
        env: environment({ SITE: stub.url }),
        signalWhen: (child) => {
          stub.seen(2).then(() => child.kill("SIGUSR2"));
        },
      });
      const { status, output } = await finished;
      assert.equal(status, 0, output);
      const warning = lineStarting(output, "::warning::") ?? "";
      assert.match(warning, /standby/, `the last answer: ${output}`);
      assert.doesNotMatch(warning, /503/, `not the first answer: ${output}`);
    } finally {
      await stub.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// AC-12: skipped when nothing is to protect

describe("AC-12: the stub sees no request when no slot changed", { concurrency: true }, () => {
  const SERVING_A = [healthz("a", "serving")];

  test("--serving asks nothing when no slot changed", { timeout: CASE_TIMEOUT_MS, todo: "AC-12" }, async () => {
    const { dir, range } = twoCommits(NO_SLOT);
    const { status, output, requests } = await servingRun({ dir, range, answers: SERVING_A });
    assert.equal(status, 0, output);
    assert.ok(output.includes(NO_CHANGE), `the run got as far as its verdict: ${output}`);
    assert.equal(requests.length, 0);
  });

  test("--serving asks nothing for a superseded range, whose head the base already contains", { timeout: CASE_TIMEOUT_MS, todo: "AC-12" }, async () => {
    const { dir, from, to } = twoCommits(ONE_SLOT.a);
    const { status, output, requests } = await servingRun({ dir, range: `${to}..${from}`, answers: SERVING_A });
    assert.equal(status, 0, output);
    assert.ok(output.includes(NO_CHANGE), `the run got as far as its verdict: ${output}`);
    assert.equal(requests.length, 0);
  });

  test("--serving asks nothing when both slots changed: the move is refused without it", { timeout: CASE_TIMEOUT_MS, todo: "AC-12" }, async () => {
    const { dir, range } = twoCommits(BOTH_SLOTS);
    const { status, output, requests } = await servingRun({ dir, range, answers: SERVING_A });
    assert.equal(status, 1, output);
    assert.ok(lineStarting(output, ERROR_PREFIX), `the refusal is the both-slots one: ${output}`);
    assert.equal(requests.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// AC-13: the pull request check does not ask

describe("AC-13: without --serving nothing asks the site", { concurrency: true }, () => {
  for (const slot of SLOTS) {
    test(`a change of server-${slot} that serves passes without --serving and the stub sees no request`, { timeout: CASE_TIMEOUT_MS, todo: "AC-13" }, async () => {
      const { dir, range } = twoCommits(ONE_SLOT[slot]);
      const { status, output, requests } = await servingRun({ dir, range, answers: [healthz(slot, "serving")], args: [] });
      assert.equal(status, 0, output);
      assert.ok(output.includes(`server-${slot}`), `the run got as far as naming the slot: ${output}`);
      assert.equal(requests.length, 0);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// The workflow, the README and AGENTS.md as text

/** The text of job `name` of a workflow file, up to the next job. */
function jobText(text, name) {
  const start = text.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `job ${name} exists`);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** The steps of a job, each as its text from `- ` to the next step. */
const stepsOf = (job) => job.split(/\n(?= {6}- )/).filter((step) => /^ {6}- /.test(step));
const indexOfStep = (steps, predicate, what) => {
  const index = steps.findIndex(predicate);
  assert.notEqual(index, -1, `a step ${what}`);
  return index;
};
const named = (name) => (step) => new RegExp(`^ {6}- name: ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").test(step);
const runs = (command) => (step) => step.split("\n").some((line) => line.replace(/^\s*(- )?run:\s*/, "").trim() === command);

const RUN_CHECK = 'bash scripts/check.sh slot-change "$BASE_SHA" HEAD';
const RUN_TEST = "node --test test/check-slot-change.test.js";
const FETCH_PRODUCTION = "git fetch -q origin +refs/heads/production:refs/remotes/origin/production";
const RUN_DEPLOY_CHECK = 'node scripts/check-slot-change.mjs --serving "refs/remotes/origin/production..$GITHUB_SHA"';

describe("AC-6: main.yml runs the check", () => {
  const main = sourceOf(".github/workflows/main.yml");

  test("job checks has the step 'A step changes at most one server slot' after the nginx revision step", { todo: "AC-6" }, () => {
    const steps = stepsOf(jobText(main, "checks"));
    const revision = indexOfStep(steps, named("A change under nginx/ raises the revision"), "A change under nginx/ raises the revision");
    const slot = indexOfStep(steps, named("A step changes at most one server slot"), "A step changes at most one server slot");
    assert.ok(slot > revision, "after the nginx revision step");
    assert.ok(runs(RUN_CHECK)(steps[slot]), `the step runs ${RUN_CHECK}`);
  });

  test("job checks runs this test file on the head commit, after the yq install test", { todo: "AC-6" }, () => {
    const steps = stepsOf(jobText(main, "checks"));
    const yq = indexOfStep(steps, runs("node --test test/check-yq-install.test.js"), "that runs the yq install test");
    const own = indexOfStep(steps, runs(RUN_TEST), `that runs ${RUN_TEST}`);
    assert.ok(own > yq, "after the yq install test step");
    assert.match(steps[own], /^ {8}if: matrix\.head\s*$/m, "only for the head commit");
  });

  test("job deploy checks the move between the nginx step and the proxies-before step, with --serving", { todo: "AC-6" }, () => {
    const steps = stepsOf(jobText(main, "deploy"));
    const pinned = indexOfStep(steps, named("Node and npm are the pinned versions"), "Node and npm are the pinned versions");
    const slot = indexOfStep(steps, named("The deployment changes at most one server slot"), "The deployment changes at most one server slot");
    const before = indexOfStep(steps, named("Proxies connected before"), "Proxies connected before");
    assert.ok(pinned < slot && slot < before, "between `Node and npm are the pinned versions` and `Proxies connected before`");
    assert.match(steps[slot], /^ {8}if: steps\.configured\.outputs\.on == 'true'\s*$/m, "only when the deployment is configured");
    const command = steps[slot].split("\n").map((line) => line.trim());
    const fetch = command.indexOf(FETCH_PRODUCTION);
    const check = command.indexOf(RUN_DEPLOY_CHECK);
    assert.notEqual(fetch, -1, `the step runs ${FETCH_PRODUCTION}`);
    assert.notEqual(check, -1, `the step runs ${RUN_DEPLOY_CHECK}`);
    assert.ok(fetch < check, "it fetches production first");
  });

  test("the three steps follow each other: the pull request check, its test, then the deploy check", { todo: "AC-6" }, () => {
    const first = main.indexOf("- name: A step changes at most one server slot");
    const second = main.indexOf(RUN_TEST);
    const third = main.indexOf("- name: The deployment changes at most one server slot");
    assert.ok(first !== -1 && first < second && second < third, `${first} < ${second} < ${third}`);
  });
});

describe("AC-13: main.yml never passes --serving in job checks", () => {
  const main = sourceOf(".github/workflows/main.yml");

  test("job checks has no --serving", { todo: "AC-13" }, () => {
    const checks = jobText(main, "checks");
    assert.ok(checks.includes("check.sh slot-change"), "the job runs the slot check");
    assert.ok(!checks.includes("--serving"), "no --serving in job checks");
  });

  test("the only --serving of main.yml is the deploy step's", { todo: "AC-13" }, () => {
    const all = main.split("--serving").length - 1;
    const deploy = jobText(main, "deploy").split("--serving").length - 1;
    assert.equal(deploy, 1, "the deploy job passes it once");
    assert.equal(all, deploy, "no other job passes it");
  });
});

describe("AC-7: README.md and AGENTS.md document the rule", () => {
  const readme = sourceOf("README.md");
  /** The text from the line that matches `heading` to the next heading of `level` marks or fewer. */
  const section = (text, heading, level) => {
    const start = text.search(heading);
    assert.notEqual(start, -1, `heading ${heading}`);
    const rest = text.slice(start);
    const afterHeading = rest.indexOf("\n") + 1;
    const end = rest.slice(afterHeading).search(new RegExp(`^#{1,${level}} `, "m"));
    return end === -1 ? rest : rest.slice(0, afterHeading + end);
  };
  const slots = section(readme, /^### Two server slots$/m, 3);
  const subsection = () => {
    assert.match(slots, /^#### Changing the servers[’'] environment$/m, "Two server slots has the subsection 'Changing the servers' environment'");
    return section(slots, /^#### Changing the servers[’'] environment$/m, 4);
  };

  test("the subsection states the rule: a deployment changes at most one server slot", { todo: "AC-7" }, () => {
    assert.match(subsection().replace(/\s+/g, " "), /at most one (server )?slot/i);
  });

  test("the subsection tells to change the slot that stands by first and why", { todo: "AC-7" }, () => {
    const text = subsection().replace(/\s+/g, " ");
    assert.match(text, /stands? by/i, "names the standby slot");
    assert.match(text, /\bfirst\b/i, "says it goes first");
    assert.match(text, /handover/i, "says why: the handover of the restarted slot");
  });

  test("the subsection gives the two pull requests: the value into the slot's environment, then into x-server-environment", { todo: "AC-7" }, () => {
    const text = subsection().replace(/\s+/g, " ");
    assert.match(text, /two pull requests/i);
    assert.ok((text.match(/x-server-environment/g) ?? []).length >= 2, "x-server-environment is named in the rule and in the second step");
    assert.match(text, /`environment`/);
  });

  test("the subsection shows both refusals, the one of the pull request check and the one of the deploy", { todo: "AC-7" }, () => {
    assert.ok((subsection().match(/::error/g) ?? []).length >= 2, "two ::error texts");
  });

  test("the subsection gives the way out of a refusal: revert, then the two pull requests", { todo: "AC-7" }, () => {
    assert.match(subsection().replace(/\s+/g, " "), /\brevert/i);
  });

  test("items 3 and 4 of 'How a change reaches the droplet' name the check", { todo: "AC-7" }, () => {
    const how = section(readme, /^### How a change reaches the droplet$/m, 3);
    const item = (number) => how.split(/^(?=\d+\. )/m).find((part) => part.startsWith(`${number}. `)) ?? "";
    assert.match(item(3).replace(/\s+/g, " "), /slot-change|at most one server slot/i, "item 3 names the check of the pull request");
    assert.match(item(4).replace(/\s+/g, " "), /\bslot\b/i, "item 4 says what the deploy job checks of the slots");
    assert.match(item(4).replace(/\s+/g, " "), /serv(es|ing)|standby|stands by/i, "item 4 says the changed slot must not be the one that serves");
  });

  test("AGENTS.md has a Rules bullet for the one-slot rule and lists slot-change among the checks", { todo: "AC-7" }, () => {
    const agents = sourceOf("AGENTS.md");
    const rules = section(agents, /^## Rules$/m, 2);
    assert.match(rules, /^- \*\*[^*]*server slot[^*]*\*\*/m, "a Rules bullet whose bold lead names the server slot");
    const deployPath = section(agents, /^## Deploy path$/m, 2);
    assert.match(deployPath, /slot-change/, "the list of checks has slot-change");
  });
});
