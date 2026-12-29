/**
 * @file `scripts/nginx-supervisor.sh` with the real nginx of the service `nginx` (torrent-tv/meta#588, openspec
 * change `wait-for-nginx-pid-file`, and `pass-reload-to-nginx` for the reload). A stand-in cannot show how the
 * image names its processes, or what the kernel does with a signal to process 1.
 *
 * The image is the one of `NGINX_IMAGE`, else the one of `docker-compose.yml`. Each case runs a container of its
 * own with the supervisor as its entrypoint, without a network and without a published port, and removes it at the
 * end. The script and the configuration are copies in a scratch directory that is mounted as a directory. Nothing
 * of a torrent is involved.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT = { timeout: 15_000 };
/** Chosen: how long nginx may take to answer as asked, at its start and after a reload. */
const ANSWER_MS = 5_000;
const IMAGE =
  process.env.NGINX_IMAGE ||
  /^  nginx:\n(?:(?: {3}.*)?\n)*? {4}image: (\S+)$/m.exec(readFileSync(path.join(INFRA, "docker-compose.yml"), "utf8"))[1];

/** Runs `docker`; a command that does not end in time is killed. */
function docker(args, timeout = 12_000) {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { encoding: "utf8", timeout, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker ${args.join(" ")}: ${stderr || error.message}`));
      else resolve({ stdout, stderr });
    });
  });
}

// A runner without the image pulls it here, outside the limit of a case.
before(
  async () => {
    try {
      await docker(["image", "inspect", IMAGE]);
    } catch {
      await docker(["pull", "-q", IMAGE], 40_000);
    }
  },
  { timeout: 55_000 },
);

/** Starts the container `ttv588-<name>-<pid>` on the scratch files `files`, `mount` (a subdirectory) at `target`. */
async function start(t, name, files, mount, target) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ttv-nginx-image-")));
  const container = `ttv588-${name}-${process.pid}`;
  t.after(async () => {
    await docker(["rm", "-f", "-v", container]);
    rmSync(dir, { recursive: true, force: true });
  });
  chmodSync(dir, 0o755);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  copyFileSync(path.join(INFRA, "scripts/nginx-supervisor.sh"), path.join(dir, "nginx-supervisor.sh"));
  await docker([
    "run", "-d", "--name", container, "--network", "none",
    "-v", `${dir}:/scratch:ro`, "-v", `${path.join(dir, mount)}:${target}:ro`,
    "--entrypoint", "/bin/sh", IMAGE, "/scratch/nginx-supervisor.sh",
  ]);

  const state = async () => JSON.parse((await docker(["inspect", "-f", "{{json .State}}", container])).stdout);
  return {
    dir,
    container,
    state,
    async assertRuns(when) {
      const { Running, ExitCode } = await state();
      if (Running) return;
      const { stderr } = await docker(["logs", container]);
      assert.fail(`the container runs ${when}; it ended with ${ExitCode}: ${stderr}`);
    },
  };
}

test("the container runs until nginx's number is in the PID file and after it, and a stop ends it with 0", { ...LIMIT }, async (t) => {
  const nginxConf = "pid /tmp/elsewhere.pid;\nevents {}\nhttp { server { listen 80; } }\n";
  const run = await start(t, "late-pid", { "etc/nginx.conf": nginxConf }, "etc", "/etc/nginx");
  await sleep(1_500);
  await run.assertRuns("before the number is written");
  await docker(["exec", run.container, "sh", "-c", "cat /tmp/elsewhere.pid > /var/run/nginx.pid"]);
  // Longer than the 1 s between two looks of the supervisor at the master.
  await sleep(1_500);
  await run.assertRuns("after the number is written");
  await docker(["stop", "-t", "10", run.container]);
  assert.equal((await run.state()).ExitCode, 0);
});

test("a configuration nginx rejects ends the container, and not with 0", LIMIT, async (t) => {
  const run = await start(t, "rejected", { "conf.d/default.conf": "no_such_directive;\n" }, "conf.d", "/etc/nginx/conf.d");
  const { stdout } = await docker(["wait", run.container]);
  assert.notEqual(Number(stdout), 0);
});

test("a HUP to the container makes nginx read its changed configuration, without a restart", { ...LIMIT }, async (t) => {
  const answering = (word) => `server { listen 80; location / { return 200 "${word}"; } }\n`;
  const run = await start(t, "reload", { "conf.d/default.conf": answering("first") }, "conf.d", "/etc/nginx/conf.d");

  /** Asks nginx until it answers `word` or `ANSWER_MS` pass; returns the last answer. */
  const answer = async (word) => {
    const deadline = Date.now() + ANSWER_MS;
    let last;
    do {
      try {
        last = (await docker(["exec", run.container, "wget", "-qO-", "-T", "1", "http://127.0.0.1/"])).stdout;
      } catch (error) {
        last = error.message;
      }
      if (last === word) break;
      await sleep(100);
    } while (Date.now() < deadline);
    return last;
  };

  assert.equal(await answer("first"), "first");
  const { StartedAt } = await run.state();
  writeFileSync(path.join(run.dir, "conf.d/default.conf"), answering("second"));
  await docker(["kill", "-s", "HUP", run.container]);
  assert.equal(await answer("second"), "second");
  await run.assertRuns("after the reload");
  assert.equal((await run.state()).StartedAt, StartedAt);
});
