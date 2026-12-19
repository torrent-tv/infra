# Tasks: The deploy checks follow what the deployment applied

Parent: torrent-tv/meta#521. Branch `fix/ttv-521-deploy-checks-follow-applied`. Acceptance criteria (AC-1 to
AC-9) are those of the issue's plan.

## 1. Code

- [x] 1.1 `scripts/verify-site.mjs`: `outcome()` (`DEPLOY_OUTCOME`, else the last `outcome=` line of
      `GITHUB_OUTPUT`, else `null` with a `// silent-ok:` comment) and `nothingApplied()` (`stale`, `unchanged`).
- [x] 1.2 `watch`: when `nothingApplied()` the job does not fail; the text gets the sentence
      `doco-cd applied nothing, so this is not a failure`; the `::warning::` branch stays for runs with problems.
- [x] 1.3 `check`: `proxies reconnected` passes without comparing when `nothingApplied()` and prints one line saying so.
- [x] 1.4 `scripts/verify-site.mjs` header comment (the `watch` paragraph and list item 5 of `check`) states the rule.
- [x] 1.5 `main.yml`: `DEPLOY_OUTCOME` for `Site after the deployment`; `!= 'unchanged'` for
      `Page after the deployment`; the comment above `Move production and apply`; a step in job `checks`
      (`if: matrix.head`) that runs `node --test test/verify-site-watch.test.js`.
- [x] 1.6 `README.md` ("How a change reaches the droplet" item 5, "Two server slots") and the header of
      `scripts/deploy.mjs` state the rule, each sentence checked against `verify-site.mjs`.
- [x] 1.7 A changeset for `"torrent-tv-infra"` (patch, `.changeset/`, lower-case file name).
- [x] 1.8 Remove the `todo` markers of the tests in the commit that makes them pass.

## 2. Test plan

### 2.1 Scope and risk

Files in scope and their tests (`test/verify-site-watch.test.js` covers all):

1. `scripts/verify-site.mjs`, `watch` (outcome, allowances, solo case): high risk. It is the gate of every
   deployment: too strict fails a deployment that changed nothing (this issue), too lax lets a deployment
   that lost proxies pass. Every case of 2.3, positive and negative, on both sides of each outcome.
2. `scripts/verify-site.mjs`, `check` (`proxies reconnected`): medium risk; the unchanged and stale
   outcomes against applied, unknown and not given.
3. `.github/workflows/main.yml` (steps `Site after the deployment`, `Page after the deployment`, job
   `checks`): medium risk; text checks of the environment variable, the `if:` and the test step.
4. `README.md` and the `deploy.mjs` header: low risk; one text check that the rule is stated in each
   place the plan names.

Out of scope: `deploy.mjs` code (outputs and exit codes unchanged; its header is covered by the text
check of item 4); `handover` and `scripts/handover-verdict.mjs` (unchanged); `verify-page.mjs` (the
workflow skips it, it is not changed); the `disk` mode and the GHCR calls (they need the network, and `check`
cases leave `/health` without a disk figure so that the script never leaves the loopback interface);
the run on the real site, the doco-cd verdict and a proxy restart on the Home Assistant host (the first
`Deploy` run after the merge is the field check). Nothing here touches torrent startup: the cases run a
script against a stub HTTP server on `127.0.0.1`.

### 2.2 Types, levels and commands

1. Integration (`node:test`, one file): the real `verify-site.mjs` as a child process against a stub HTTP
   server on `127.0.0.1` (system-picked port), a scratch working directory with `docker-compose.yml` and
   `nginx/revision.common`, and a scratch `GITHUB_OUTPUT` file: `node --test test/verify-site-watch.test.js`.
   The lowest level that shows AC-1 to AC-5: the outcome is read in the script's own process and its
   verdict is the exit status and output lines the workflow acts on.
2. Text (the same file): AC-6, AC-7 and AC-8 read the workflow, the README and the script headers as
   text, as `test/check-yq-install.test.js` does (no YAML library, no new package).
3. Pass/fail command: `bash scripts/check.sh all`, with the node test steps of job `checks`
   (infra has no `npm test`).
4. Checks for the reviewer, not expressible as durable `node:test` cases:
   1. AC-6, with yq at the version `bash scripts/check.sh yq-install` installs: the query on
      `Page after the deployment` prints an expression containing `!= 'stale'` and `!= 'unchanged'`; the query
      `.env.DEPLOY_OUTCOME` on `Site after the deployment` prints `${{ steps.deploy.outputs.outcome }}`.
   2. AC-7: `yq '.jobs.checks.steps[].run' .github/workflows/main.yml | grep -c 'verify-site-watch.test.js'`
      prints 1, and the `Checks` run of the pull request passes with that step.
   3. AC-8: each sentence that states the rule is read against `verify-site.mjs`.
   4. AC-9: `proposal.md` and `tasks.md` exist, and the changeset file exists (`.changeset/`, patch for
      `torrent-tv-infra`). A test would fail after the release deletes the changeset and the change is archived,
      so the check is run once, on the pull request.

### 2.3 Case coverage

The stub answers `/healthz` as slot `a` serving (any slot except `solo` makes the watcher strict) and
`/api/proxy-clients/health` with one proxy; a case changes the list after the watcher's first answer, waits
for the stub's own count of answers, and sends SIGTERM. Cases that need a gap longer than 20 s move the
watcher's `Date.now` by 25 s through a preload and SIGUSR2; no case waits for real seconds.

Positive (the behaviour the AC asks for):
1. `unchanged` and `stale` with an empty list: exit 0, a `::warning::during the deployment:` line holding
   `doco-cd applied nothing, so this is not a failure` and `missing from`, no `::error::` (AC-1).
2. The outcome source: the last `outcome=` line of `GITHUB_OUTPUT` wins; `DEPLOY_OUTCOME` wins over the
   file; `DEPLOY_OUTCOME` alone works with no file (AC-1).
3. `unchanged` with answers of 502: exit 0, the warning line with `doco-cd applied nothing` and a failed
   count above 0 (AC-3).
4. `check` with `DEPLOY_OUTCOME` `unchanged` or `stale`, a proxy in `before.json` and an empty pool: the
   output has `ok: proxies reconnected`, no `::error::proxies reconnected`, and for `unchanged` the words
   `applied nothing` (AC-5).
   The same with a pool endpoint that answers 502: `ok: proxies reconnected`, no `::error::proxies reconnected`
   (the proxy list is not read when nothing was applied) (AC-5).
5. Workflow and docs text (AC-6, AC-7, AC-8).

Negative (each states the expected error; these cases pass on the unchanged script and guard it):
1. `applied`, `unknown`, an outcome file without an `outcome=` line, no `GITHUB_OUTPUT` at all, and a file
   whose last line is `applied` after an earlier `unchanged`: exit 1, a line starting
   `::error::during the deployment:` with an empty count above 0 and `proxy-1 missing from`, and no
   `applied nothing` (AC-2).
2. `applied` with answers of 502: exit 1, `::error::` with a failed count above 0 (AC-3).
3. `check` with `applied`, `unknown` or no outcome: `::error::proxies reconnected: not reconnected yet: proxy-1`
   and no `ok: proxies reconnected` (AC-5). With `applied` and a pool answering 502:
   `::error::proxies reconnected: proxy health answered 502` (AC-5).
4. `NGINX_BOOTSTRAP=true` and `NGINX_LIVE_UPGRADE=true` with a gap longer than 20 s: exit 1 (AC-4).
5. `NGINX_LIVE_UPGRADE=true` with answers of 502: exit 1, an HTTP failure stays fatal (AC-4).

Boundary: the gap shorter than the allowance (exit 0 with the allowance sentence) against longer than it
(exit 1), for bootstrap and for upgrade; a slot `solo` with an empty list (exit 0, the sentence
`the server ran alone before the deployment`, no annotation); `outcome=` absent in every form
(no file, no line, no variable). Not covered: a gap of exactly 20 s (`<=` on two real timestamps of the
watcher cannot be set exactly from outside; the cases on both sides bound it), the allowances combined with
`stale` or `unchanged` (the idle rule makes them moot, and the two rules do not interact in the code the plan
describes), the `disk` mode (network), real SIGTERM timing of the workflow step (field check).

### 2.4 Rules and exit

1. Each new test of unwritten behaviour is marked `todo` with its AC id and fails before the code exists:
   `timeout 120 node --test test/verify-site-watch.test.js` runs 27 tests; the 12 marked `todo` fail and
   the 15 guards pass on the unchanged code. Failures: AC-1 and AC-3 `1 !== 0` with the `::error::during the
   deployment:` line in the message; AC-5 `::error::proxies reconnected: not reconnected yet: proxy-1`; AC-6 the
   site step has no `DEPLOY_OUTCOME`; AC-7 no step runs the file; AC-8 no `applied nothing` in the README
   sections, the script or the `deploy.mjs` header. The 15 guards (AC-2, AC-4 and the applied halves of AC-3
   and AC-5) have no failing state before the code, because they describe behaviour the change must keep;
   each was shown to fail under mutation of the unchanged script.
2. Deterministic: a scratch directory per case, the stub's own answer counter instead of timers, the
   fake clock instead of waiting for 20 s, no network beyond `127.0.0.1`, no dependence on test order.
   The `check` cases take about 5 s each: the script holds the signalling WebSocket for its own 5 s
   (`HOLD_MS`), which the cases cannot shorten.
3. Every case has a backstop timeout; the child process has the same bound and is killed with SIGKILL.
4. Exit: `bash scripts/check.sh all`, with the node test steps of job `checks` (task 1.5).
