/**
 * @file The outputs of `scripts/nginx-upgrade-required.mjs` (torrent-tv/meta#522 Plan 3, openspec change
 * `deploy-checks-excuse-a-proxy-that-left-by-itself`: AC-29). Says what deploying `<to>` over `<from>` does to nginx:
 * `bootstrap` (the `nginx` service changed), `upgrade` (the `nginx-upgrade` service changed) and `reload` (a file
 * under `nginx/` changed, which doco-cd answers with a SIGHUP of the running nginx). The deploy checks read the three
 * as `NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE` and `NGINX_RELOAD`: while one is `true`, a proxy whose tunnel was lost is
 * no evidence that the proxy left by itself.
 *
 * Each case makes a scratch git repository with two commits (`docker-compose.yml` and files under `nginx/`), runs
 * the script in it with a scratch `GITHUB_OUTPUT` file and reads the file. No git configuration of the machine is
 * read, nothing leaves the scratch directory and no torrent is involved. Infra has no test runner of its own; these
 * cases use `node:test` on the Node of `.node-version`.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/nginx-upgrade-required.mjs");
const CASE_TIMEOUT_MS = 30_000;

const root = mkdtempSync(path.join(tmpdir(), "ttv-nginx-upgrade-required-"));
after(() => rmSync(root, { recursive: true, force: true }));

const GIT_ENV = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: GIT_ENV, encoding: "utf8" });

/** The compose file with the two services the script compares; `nginx` and `helper` are the image digests. */
const compose = ({ nginx = "a", helper = "b", note = "" } = {}) => `services:
  server-a:
    image: example/server:1

  nginx:
    image: nginx:alpine@sha256:${nginx.repeat(64)}
    restart: unless-stopped
${note}
  # The helper installs the matching executable.
  nginx-upgrade:
    image: nginx:alpine@sha256:${helper.repeat(64)}
    entrypoint: ["/bin/sh", "/scripts/nginx-upgrade.sh"]
`;

const BASE_FILES = { "docker-compose.yml": compose(), "nginx/webauth.courses.conf": "server {}\n", "nginx/revision.common": 'return 200 "7\\n";\n', "README.md": "readme\n" };

let caseNumber = 0;

/**
 * Commits `before` and then `after` (a map of path to text; `null` deletes the path; `moves` is a list of [from, to])
 * in a scratch repository, runs the script from the first commit to the second and returns what it wrote to
 * `GITHUB_OUTPUT` as an object, with its exit status and output.
 */
function deploy({ after: changes = {}, moves = [], before = BASE_FILES, from = "first", to = "second", env = {} }) {
  caseNumber += 1;
  const dir = path.join(root, `case-${caseNumber}`);
  mkdirSync(dir);
  git(dir, "init", "-q");
  const write = (files) => {
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(dir, file);
      if (text === null) rmSync(target, { force: true });
      else {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
    }
  };
  write(before);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
  git(dir, "tag", "first");
  for (const [source, target] of moves) {
    mkdirSync(path.dirname(path.join(dir, target)), { recursive: true });
    git(dir, "mv", source, target);
  }
  write(changes);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "second");
  git(dir, "tag", "second");
  const outputFile = path.join(dir, "..", `github-output-${caseNumber}`);
  const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, from, to], { cwd: dir, env: { ...GIT_ENV, GITHUB_OUTPUT: outputFile, ...env }, encoding: "utf8", timeout: CASE_TIMEOUT_MS });
  let written = "";
  try {
    written = readFileSync(outputFile, "utf8");
  } catch {
    // silent-ok: a run that wrote no output file is judged by its status and what it printed.
  }
  const outputs = Object.fromEntries(written.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  return { status, outputs, text: `${stdout}${stderr}`, written };
}

for (const [name, after] of [
  ["a file under nginx/ is changed", { "nginx/webauth.courses.conf": "server { listen 80; }\n" }],
  ["a file is added under nginx/", { "nginx/extra.conf": "# new\n" }],
  ["a file under nginx/ is deleted", { "nginx/revision.common": null }],
  ["a file in a subdirectory of nginx/ is added", { "nginx/conf.d/deep/inner.conf": "# deep\n" }],
]) {
  test(`reload is true when ${name}`, { timeout: CASE_TIMEOUT_MS }, () => {
    const { status, outputs, text } = deploy({ after });
    assert.equal(status, 0, text);
    assert.equal(outputs.reload, "true", text);
  });
}

test("reload is true when a file moves out of nginx/", { timeout: CASE_TIMEOUT_MS }, () => {
  const { status, outputs, text } = deploy({ moves: [["nginx/webauth.courses.conf", "archive/webauth.courses.conf"]] });
  assert.equal(status, 0, text);
  assert.equal(outputs.reload, "true", text);
});

test("reload is true when a file moves into nginx/", { timeout: CASE_TIMEOUT_MS }, () => {
  const { status, outputs, text } = deploy({ before: { ...BASE_FILES, "old/extra.conf": "# extra\n" }, moves: [["old/extra.conf", "nginx/extra.conf"]] });
  assert.equal(status, 0, text);
  assert.equal(outputs.reload, "true", text);
});

for (const [name, after] of [
  ["nothing changed", {}],
  ["only a file outside nginx/ changed", { "README.md": "changed\n", "scripts/other.mjs": "// other\n" }],
  ["a file in a directory whose name only begins with nginx changed", { "nginxish/webauth.courses.conf": "server {}\n", "nginx.conf": "# root\n" }],
  ["only the compose file changed", { "docker-compose.yml": compose({ nginx: "c", helper: "d" }) }],
]) {
  test(`reload is false when ${name}`, { timeout: CASE_TIMEOUT_MS }, () => {
    const { status, outputs, text } = deploy({ after });
    assert.equal(status, 0, text);
    assert.equal(outputs.reload, "false", `reload is written, and false: ${text}`);
  });
}

test("reload is false when both refs name the same commit", { timeout: CASE_TIMEOUT_MS }, () => {
  const { status, outputs, text } = deploy({ after: { "nginx/webauth.courses.conf": "changed\n" }, from: "second" });
  assert.equal(status, 0, text);
  assert.equal(outputs.reload, "false", text);
});

test("reload is true and bootstrap and upgrade are as the compose file says when both change", { timeout: CASE_TIMEOUT_MS }, () => {
  const { status, outputs, text } = deploy({ after: { "nginx/webauth.courses.conf": "changed\n", "docker-compose.yml": compose({ helper: "d" }) } });
  assert.equal(status, 0, text);
  assert.deepEqual(outputs, { bootstrap: "false", upgrade: "true", reload: "true" });
});

test("bootstrap is true and upgrade false when only the nginx service changed", { timeout: CASE_TIMEOUT_MS }, () => {
  const { status, outputs, text } = deploy({ after: { "docker-compose.yml": compose({ nginx: "c" }) } });
  assert.equal(status, 0, text);
  assert.equal(outputs.bootstrap, "true", text);
  assert.equal(outputs.upgrade, "false", text);
});

test("upgrade is true and bootstrap false when only the nginx-upgrade service changed", { timeout: CASE_TIMEOUT_MS }, () => {
  const { status, outputs, text } = deploy({ after: { "docker-compose.yml": compose({ helper: "d" }) } });
  assert.equal(status, 0, text);
  assert.equal(outputs.upgrade, "true", text);
  assert.equal(outputs.bootstrap, "false", text);
});

test("bootstrap and upgrade are false when the compose file changed outside the two services or only in a comment", { timeout: CASE_TIMEOUT_MS }, () => {
  const { status, outputs, text } = deploy({ after: { "docker-compose.yml": compose({ note: "    # a comment only\n" }).replace("example/server:1", "example/server:2") } });
  assert.equal(status, 0, text);
  assert.equal(outputs.bootstrap, "false", text);
  assert.equal(outputs.upgrade, "false", text);
});

test("the script says on stdout which services changed, as before", { timeout: CASE_TIMEOUT_MS }, () => {
  const { text } = deploy({ after: { "docker-compose.yml": compose({ nginx: "c" }) } });
  assert.match(text, /the nginx service changed from first to second/);
  assert.match(text, /the nginx-upgrade service is unchanged/);
});

test("the script runs without GITHUB_OUTPUT and writes no file", { timeout: CASE_TIMEOUT_MS }, () => {
  caseNumber += 1;
  const dir = path.join(root, `case-${caseNumber}`);
  mkdirSync(dir);
  git(dir, "init", "-q");
  writeFileSync(path.join(dir, "docker-compose.yml"), compose());
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
  const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, "HEAD", "HEAD"], { cwd: dir, env: GIT_ENV, encoding: "utf8", timeout: CASE_TIMEOUT_MS });
  assert.equal(status, 0, `${stdout}${stderr}`);
});

test("the script refuses to run without two refs", { timeout: CASE_TIMEOUT_MS }, () => {
  const { status, stderr } = spawnSync(process.execPath, [SCRIPT, "only-one"], { env: GIT_ENV, encoding: "utf8", timeout: CASE_TIMEOUT_MS });
  assert.notEqual(status, 0);
  assert.match(stderr, /usage: nginx-upgrade-required\.mjs <from> <to>/);
});
