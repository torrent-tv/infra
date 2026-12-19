/**
 * @file The page check `scripts/verify-page.mjs` after a deployment (torrent-tv/meta#522, openspec change
 * `missing-proxies-never-fail-deploy`: AC-6). When the page finds no proxy, the script reads the pool
 * (`/api/proxy-clients/health`): an empty pool is stated and does not fail the deployment, a pool that
 * cannot be read fails it as the page's own error, and a pool that lists proxies while the page found none
 * fails it. A page that found a proxy still has to open its picker without an error.
 *
 * The script needs the `playwright` package, which the repository does not install (the deploy job does).
 * Each case copies `verify-page.mjs` and `proxy-pool.mjs` into a scratch directory under the system's
 * temporary directory, puts a fake `playwright` module beside them (`chromium.launch()` gives a page that
 * answers as the case's `FAKE_PAGE` says), starts a stub of the pool endpoint on 127.0.0.1 (a port the
 * system picks) and runs `node verify-page.mjs` with `SITE` pointing at it. No browser starts, nothing leaves
 * the loopback interface and no torrent is involved; the scratch directory is removed by the case.
 * The failing cases retry once before their deadline (5 s between tries), so the cases run side by side.
 * Infra has no test runner of its own; these cases use `node:test` on the Node of `.node-version`.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CASE_TIMEOUT_MS = 60_000;

/** The fake `playwright`: one page whose answer to the page's own request, picker and error dialog come from `FAKE_PAGE`. */
const FAKE_PLAYWRIGHT = `
const page = JSON.parse(process.env.FAKE_PAGE);
export const chromium = {
  launch: async () => ({
    newPage: async () => ({
      waitForResponse: (predicate) => new Promise((resolve) => {
        const response = {
          url: () => \`\${process.env.SITE}/api/proxy-clients/\${page.endpoint ?? "health"}\`,
          ok: () => page.status < 400,
          status: () => page.status,
          json: async () => page.answer,
        };
        if (predicate(response)) resolve(response);
      }),
      goto: async () => {},
      waitForSelector: async (selector) => {
        if (selector === "dialog#torrent[open]" && !page.picker) throw new Error("the picker did not open");
      },
      $: async (selector) => (selector === "dialog#error[open]" && page.error !== undefined ? {} : null),
      textContent: async () => page.error,
      close: async () => {},
    }),
    close: async () => {},
  }),
};
`;

/** A stub of the pool endpoint: answers `status` and `body` (text as it is, or any other value as JSON); `requests` counts the asks. */
async function servePool(body, status = 200) {
  const stub = { requests: 0 };
  const server = createServer((request, response) => {
    stub.requests += 1;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.url = `http://127.0.0.1:${server.address().port}`;
  stub.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return stub;
}

/**
 * Runs the page check. `page` is what the fake page finds: `answer` and `status` of its own request to the
 * server (`endpoint` `health` or `choose`), `picker` whether the picker opens, `error` the text of an error
 * dialog (absent: none). `pool` is the body the stub pool answers, with `poolStatus`. Returns the exit status,
 * the output, the job summary and how often the pool was asked.
 */
async function run({ page, pool = { clients: [] }, poolStatus = 200, deadline = "3000" }) {
  const dir = mkdtempSync(path.join(tmpdir(), "ttv-verify-page-"));
  const stub = await servePool(pool, poolStatus);
  try {
    for (const file of ["verify-page.mjs", "proxy-pool.mjs"]) copyFileSync(path.join(INFRA, "scripts", file), path.join(dir, file));
    mkdirSync(path.join(dir, "node_modules/playwright"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules/playwright/package.json"), JSON.stringify({ name: "playwright", version: "0.0.0", type: "module", exports: "./index.js" }));
    writeFileSync(path.join(dir, "node_modules/playwright/index.js"), FAKE_PLAYWRIGHT);
    const summaryFile = path.join(dir, "summary.md");
    const child = spawn(process.execPath, ["verify-page.mjs"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        SITE: stub.url,
        VERIFY_DEADLINE_MS: deadline,
        GITHUB_STEP_SUMMARY: summaryFile,
        FAKE_PAGE: JSON.stringify({ status: 200, picker: true, ...page }),
      },
      timeout: CASE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    const status = await new Promise((resolve) => child.on("close", resolve));
    return { status, output, summary: existsSync(summaryFile) ? readFileSync(summaryFile, "utf8") : "", poolAsks: stub.requests };
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const NO_PROXY = "No proxy is listed, so the page was not checked";
const ERROR = "::error::the page did not become usable: ";
const PAGE_FOUND_NONE = { answer: { clients: [] } };
const lineStarting = (output, prefix) => output.split("\n").find((line) => line.startsWith(prefix));

/** An empty pool is stated, to the log and to the job summary, and does not fail: no error, no retry, the pool read once. */
function assertStatedAndPassed({ status, output, summary, poolAsks }) {
  assert.equal(status, 0, output);
  assert.ok(output.includes(NO_PROXY), output);
  assert.ok(summary.includes(`### Page after deployment\n\n${NO_PROXY}`), `the job summary states it too: ${summary}`);
  assert.equal(output.includes("::error::"), false, output);
  assert.equal(output.includes("retrying"), false, `it does not wait for a proxy: ${output}`);
  assert.equal(poolAsks, 1, "the pool is read once");
}

describe("the page check", { concurrency: true }, () => {
  /** What the page found and what the pool lists, when the pool is empty: `[name, page, pool]`. */
  const EMPTY_POOLS = [
    ["no proxy and the pool lists none", PAGE_FOUND_NONE, { clients: [] }],
    ["no proxy and the pool lists none while left names a proxy", PAGE_FOUND_NONE, { clients: [], left: [{ id: "proxy-1", code: 1000, ownStop: true }] }],
    ["no proxy and the pool lists none while left has no known shape", PAGE_FOUND_NONE, { clients: [], left: "proxy-1" }],
    ["no candidate from choose and the pool lists none", { endpoint: "choose", answer: { chosen: null, candidates: [] } }, { clients: [] }],
    ["no answer of its own (a 503) and the pool lists none", { answer: { clients: [{ id: "proxy-1" }] }, status: 503 }, { clients: [] }],
  ];
  for (const [name, page, pool] of EMPTY_POOLS) {
    test(`passes and states that the page was not checked when the page found ${name}`, { timeout: CASE_TIMEOUT_MS, todo: "AC-6" }, async () => {
      assertStatedAndPassed(await run({ page, pool }));
    });
  }

  /** A pool that cannot be read is the page's error, retried until the deadline: `[name, pool, status, message]`. */
  const UNREADABLE_POOLS = [
    ["answers 502", { clients: [] }, 502, /proxy health answered 502/],
    ["answers a body that is not JSON", "not json", 200, /JSON/],
    ["answers a body without clients", {}, 200, /./],
  ];
  for (const [name, pool, poolStatus, message] of UNREADABLE_POOLS) {
    test(`fails with the error of the pool read when the page found no proxy and the pool ${name}`, { timeout: CASE_TIMEOUT_MS, todo: "AC-6" }, async () => {
      const { status, output, poolAsks } = await run({ page: PAGE_FOUND_NONE, pool, poolStatus });
      assert.equal(status, 1, output);
      const line = lineStarting(output, ERROR);
      assert.ok(line, output);
      assert.match(line.slice(ERROR.length), message, line);
      assert.equal(output.includes("the page found"), false, `the error is the pool's, not the page's: ${output}`);
      assert.ok(output.includes("not usable yet ("), `it retried: ${output}`);
      assert.ok(poolAsks >= 2, `the pool was read again: ${poolAsks}`);
    });
  }

  test("fails when the pool lists proxies while the page found none", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await run({ page: PAGE_FOUND_NONE, pool: { clients: [{ id: "proxy-1" }] } });
    assert.equal(status, 1, output);
    assert.ok(output.includes(`${ERROR}the page found 0 proxies (status 200)`), output);
    assert.ok(output.includes("not usable yet (the page found 0 proxies (status 200)); retrying"), `it retried: ${output}`);
    assert.equal(output.includes(NO_PROXY), false, output);
  });

  test("prints no text of a pool answer when the pool lists proxies while the page found none", { timeout: CASE_TIMEOUT_MS }, async () => {
    const pool = { clients: [{ id: "x\n::error::injected" }], left: [{ id: "y\n::error::injected", code: 1000, ownStop: true }] };
    const { status, output } = await run({ page: PAGE_FOUND_NONE, pool });
    assert.equal(status, 1, output);
    assert.equal(output.includes("injected"), false, output);
  });

  test("passes when the page found a proxy and the picker opens, without reading the pool", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output, summary, poolAsks } = await run({ page: { answer: { clients: [{ id: "proxy-1" }] } } });
    assert.equal(status, 0, output);
    assert.match(output, /the page is usable after \d+\.\d s with 1 proxy\(ies\)/, output);
    assert.ok(summary.startsWith("### Page after deployment\n\nUsable after "), summary);
    assert.equal(output.includes("::error::"), false, output);
    assert.equal(poolAsks, 0, "the pool is not read when the page found a proxy");
  });

  test("passes when the page was offered candidates by choose and the picker opens", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await run({ page: { endpoint: "choose", answer: { chosen: { id: "proxy-1" }, candidates: [{ id: "proxy-1" }, { id: "proxy-2" }] } } });
    assert.equal(status, 0, output);
    assert.match(output, /the page is usable after \d+\.\d s with 2 proxy\(ies\)/, output);
  });

  test("fails when the page found a proxy and shows an error dialog", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output } = await run({ page: { answer: { clients: [{ id: "proxy-1" }] }, error: "the proxy cannot be reached" } });
    assert.equal(status, 1, output);
    assert.ok(output.includes(`${ERROR}the page shows an error: the proxy cannot be reached`), output);
    assert.equal(output.includes("the page is usable"), false, output);
  });

  test("fails when the page found a proxy and the picker does not open", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { status, output, poolAsks } = await run({ page: { answer: { clients: [{ id: "proxy-1" }] }, picker: false } });
    assert.equal(status, 1, output);
    assert.ok(output.includes(`${ERROR}the picker did not open`), output);
    assert.equal(poolAsks, 0, "the pool is not read when the page found a proxy");
  });
});
