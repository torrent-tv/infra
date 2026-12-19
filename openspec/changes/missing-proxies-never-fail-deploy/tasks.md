# Tasks: A missing proxy never fails the deployment

Parent: torrent-tv/meta#522, "Plan 4: missing proxies never fail Deploy". Branch `fix/ttv-522-report-missing-proxies`, cut at
`2862d25` (infra 0.0.96). Acceptance criteria AC-1 to AC-9 are those of that plan and are tested below; AC-10 is the field check.
Line numbers are those of `2862d25`.

## 1. Code

- [ ] 1.1 `scripts/proxy-pool.mjs` (header :1-16 rewritten): remove `isOwnStop`, `ownStops`, `onlyOwnStops`, `unexplained`,
      `stoppedAlone` and the `left` parsing. Keep `get`, `printable` and `readPool` with its status check, `response.json()` and
      `answer.clients.map`; `readPool` returns `{ ids }`. The exports are exactly `get`, `printable`, `readPool`. The module prints nothing.
- [ ] 1.2 `scripts/verify-site.mjs` (header :21-61 rewritten; import `get, printable, readPool`):
      `check` item 5 keeps the `nothingApplied()` return, reads the pool once and prints
      `proxies reconnected: not listed now, which does not fail the deployment: <ids>` (each id through `printable`, joined by ", ")
      or `proxies reconnected: every proxy connected before is listed`, also into the job summary under the table.
      `watch`: remove `nginxUpgrade`, `firstEmptyAt`/`lastEmptyAt`, `leftAlone`, the `ownStops` branch, the "nginx upgrade allows"
      text and `reconnectWithinAllowance`; an answer is empty when the list is empty and `before` is not; `problems` is
      `samples.failed > 0`; the error condition is `strict && !idle && !bootstrapWithinAllowance && samples.failed > 0`; the text adds
      `a missing proxy does not fail the deployment` when an answer was empty or a proxy was missing. Keep `outcome()`/`nothingApplied()`,
      `NGINX_RECONNECT_MS`, `nginxBootstrap`, `strict`, the `idle` sentence, `proxies` mode, `handover`, `disk`. Nothing from the pool
      answer is printed; ids come from `before`, after a fixed prefix, through `printable`.
- [ ] 1.3 `scripts/verify-page.mjs` (header :7-11 rewritten; import `readPool`): when `proxies < 1`, `readPool(SITE)` without `catch`; with
      no ids print `No proxy is listed, so the page was not checked; a missing proxy does not fail the deployment.` to the log and to the
      summary section `### Page after deployment` and `break`; with ids throw `the page found ${proxies} proxies (status ...)` as before.
- [ ] 1.4 `scripts/nginx-upgrade-required.mjs`: remove `upgrade` and the header sentences about it; write `bootstrap=` only. The name stays.
- [ ] 1.5 `.github/workflows/main.yml`: rename the step of `test/proxy-pool.test.js` to
      `The deploy checks read the pool once and fail on a failed answer`; add after it, `if: matrix.head`, the step
      `The page check reports an empty pool and fails on a failed answer` running `node --test test/verify-page.test.js`;
      remove `NGINX_LIVE_UPGRADE` from `Move production and apply` and keep `NGINX_BOOTSTRAP` and step `nginx`; rewrite the
      comments of `Move production and apply` and `Page after the deployment` to state the rule; the condition of the page step stays.
- [ ] 1.6 `README.md`: item 5 of "How a change reaches the droplet" and the watcher paragraph of "Two server slots" state
      `A missing proxy does not fail the deployment: the checks state it. A failed answer of /api/proxy-clients/health still fails
      (except where nothing was applied, solo, or within the 20 s of the nginx bootstrap).`; remove the `left` and own-stop
      sentences and "proxy lists that remain empty beyond the measured reconnect window".
- [ ] 1.7 A changeset `.changeset/missing-proxies-never-fail-deploy.md` whose front matter is `"torrent-tv-infra": patch`.
- [ ] 1.8 Remove the `todo` markers of the tests in the commit that makes them pass (the unmark patch).

## 2. Test plan

### 2.1 Scope and risk

Files in scope and their tests:

1. `scripts/verify-site.mjs`, `watch`: high risk. It is the gate of every deployment: too strict fails a deployment for a proxy the
   deployment did not drop, too lax lets a failed answer of the server through. `test/verify-site-watch.test.js` (AC-2, AC-3, AC-7).
2. `scripts/verify-site.mjs`, `check` and `handover`: high risk for the same reason, medium for `handover`, which does not change.
   `test/verify-site-watch.test.js` (AC-1, AC-4, AC-5, AC-7).
3. `scripts/proxy-pool.mjs`: high risk, the one place that decides what a failed answer is. `test/proxy-pool.test.js` (AC-4, AC-8).
4. `scripts/verify-page.mjs`: medium risk. It runs only with the `playwright` package, which the repository does not install
   (`main.yml` installs it in the deploy job only), so `test/verify-page.test.js` runs the real script in a scratch directory against a
   fake `playwright` module (AC-6).
5. `scripts/nginx-upgrade-required.mjs`: low risk. Its output is the contract with `main.yml` (AC-8).
6. `.github/workflows/main.yml`, `README.md` and the script headers: documentation and workflow. Text cases of
   `test/verify-site-watch.test.js` (AC-9), because the plan lists them as checks of the change and each would otherwise drift.

Out of scope: `deploy.mjs` (header :15-18 stays true); the `disk` mode and GHCR (network; the `check` disk item is only the
stub's expected failure); the server and the proxy; the live deployment (AC-10, the field check). `handover` is not changed; two
cases pin the two failures that AC-5 names, and one passing case shows the stub reaches `done`. The 10 s timeout of `get` has one
case of 10 s; it is not new code but it is what makes "no answer" a failed answer. Nothing here touches torrent startup: every
case runs a script against a stub HTTP server on `127.0.0.1`.

### 2.2 Types, levels and commands

1. Integration (`node:test`): the real `verify-site.mjs` as a child process against a stub of the site on `127.0.0.1` (system-picked
   port), a scratch working directory, a scratch `GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY`: `node --test test/verify-site-watch.test.js`.
   The lowest level for AC-1 to AC-5 and AC-7: the verdict is the exit status and the output lines the workflow acts on. The cases that run
   `check` or `handover` hold the signalling WebSocket for 5 s (`HOLD_MS`, which they cannot shorten) and run side by side in one `describe`.
2. Integration (`node:test`): the real `verify-page.mjs` and `proxy-pool.mjs`, copied into a scratch directory under the system's
   temporary directory with a fake `node_modules/playwright`, against a stub pool on `127.0.0.1`: `node --test test/verify-page.test.js`.
   No browser starts. The failing cases retry once (5 s between tries), so they run side by side too.
3. Unit (`node:test`): `proxy-pool.mjs` against a stub on `127.0.0.1`, and the removed names as text: `node --test test/proxy-pool.test.js`.
4. Pass/fail command (the three steps of job `checks`, infra has no `npm test`):
   `timeout 120 node --test test/proxy-pool.test.js test/verify-site-watch.test.js test/verify-page.test.js`.
5. Checks for the reviewer, run once on the pull request, not durable cases (the changeset is deleted by the release and the
   change is archived):
   1. `git grep -nE "isOwnStop|ownStops|onlyOwnStops|unexplained|stoppedAlone|leftAlone|ownStop|firstEmptyAt|lastEmptyAt|reconnectWithinAllowance|NGINX_LIVE_UPGRADE|nginxUpgrade|outputs\.upgrade" -- scripts .github README.md`
      prints nothing (it prints matches on `2862d25`); the same names are a durable case of `test/proxy-pool.test.js`.
   2. `node --check` of each changed `.mjs`.
   3. The three files of this change exist and `.changeset/missing-proxies-never-fail-deploy.md` names `"torrent-tv-infra": patch`;
      `bash scripts/check.sh changeset-format origin/main HEAD` passes.
   4. `gh pr checks <n> -R torrent-tv/infra` shows `Checks` passed.

### 2.3 Acceptance criteria, test files and cases

The stub answers `/healthz` as slot `a` serving (any slot except `solo` makes the watcher strict), the pool endpoint with `{ clients }`,
and `left` or a raw body when the case gives one. Case names are those of the files; a name with `<...>` stands for the cases of a loop.
Cases marked todo carry `{ todo: 'AC-n' }` and fail on `2862d25` for the reason given; the others are guards that pass on it.

1. AC-1, a proxy that is not listed passes `check` and is printed (`test/verify-site-watch.test.js`), all todo (on `2862d25` `check` fails
   `proxies reconnected` with `not reconnected yet: proxy-1`, or has no such line):
   `check passes and states a proxy that is not listed when the outcome is <applied | unknown | not given>`;
   `check states that every proxy connected before is listed`;
   `check names only the proxy that is not listed while another proxy is listed`;
   `check names every proxy that is not listed, in the order of the before list`;
   `check treats a proxy the answer states left for like any other that is not listed` (an own-stop entry is ignored);
   `check reads the pool once and does not wait for a proxy that is not listed` (the stub counts one ask under a 12 s deadline; on
   `2862d25` the item retries and fails). Each asserts `ok: proxies reconnected`, the exact line in the output and in the
   `GITHUB_STEP_SUMMARY` file, and that the only `::error::` line is `disk space:`.
2. AC-2, an empty list or a missing proxy during `watch` is reported and exits 0 (`test/verify-site-watch.test.js`), all todo except the last
   two (on `2862d25` the job exits 1 with `::error::during the deployment:`, or a `::warning::` line is printed, or the sentence
   `a missing proxy does not fail the deployment` and the plain count are missing):
   `watch reports an empty list and does not fail when the outcome is <outcome=applied | outcome=unknown | no outcome line | no GITHUB_OUTPUT>`;
   `watch reports an empty list as a plain line when doco-cd's outcome was <unchanged | stale>`;
   `watch reports an empty list when the server ran alone before the deployment`;
   `watch reports an empty list when the gap is longer than 20 s` (`skip`);
   `watch reports an empty list with <the nginx bootstrap | NGINX_LIVE_UPGRADE=true, which is no longer read>` and the same
   `when the gap is longer than 20 s`;
   `watch names every proxy that is missing when the list is empty`;
   `watch reports a proxy that is missing from a non-empty list and does not fail`;
   `watch reports a proxy that is missing when the answer states left for it, as for any other`;
   guards: `watch states that every proxy connected before was listed when none is missing` (no sentence),
   `watch counts no empty list when no proxy was connected before`.
   Each asserts exit 0, no line that starts with `::`, a `during the deployment:` line with a non-zero `empty` count, `proxy-1 missing from <n>`
   with `n` equal to the empty count, and the sentence.
3. AC-3, failed answers in `watch` keep their rule (`test/verify-site-watch.test.js`), all guards:
   `watch fails on <a 502 | a 200 with a body that is not JSON | a 200 with a body without clients> when the outcome is <outcome=applied |
   outcome=unknown | no outcome line | no GITHUB_OUTPUT>` (exit 1, `::error::during the deployment:`, non-zero `failed`);
   `watch fails when the last outcome line of GITHUB_OUTPUT is applied`;
   `watch states and does not fail on a failed answer when doco-cd's outcome was <unchanged | stale>` (`::warning::`, `applied nothing`);
   `watch takes the last outcome line of GITHUB_OUTPUT`, `watch takes DEPLOY_OUTCOME before the GITHUB_OUTPUT file`,
   `watch takes DEPLOY_OUTCOME when there is no GITHUB_OUTPUT file` (the outcome rules, on a failed answer);
   `watch allows failed answers during the nginx bootstrap while the gap stays within 20 s` (`::warning::`, `initial nginx setup allows at most 20 s`);
   `watch fails on failed answers during the nginx bootstrap when the gap is longer than 20 s`;
   `watch fails on a failed answer when NGINX_LIVE_UPGRADE is true, which it no longer reads`;
   `watch only states a failed answer when the server ran alone before the deployment`;
   `watch fails on a failed answer that carries a left entry`;
   `proxies prints the listed ids as a JSON array and ignores left`, `proxies fails on a failed answer and prints no list`.
4. AC-4, failed answers in `check` keep their rule (`test/verify-site-watch.test.js`; `test/proxy-pool.test.js`), all guards:
   `check fails on <a 502 | a 200 with a body that is not JSON | a 200 with a body without clients> when the outcome was applied`;
   `check does not read the proxy list when doco-cd's outcome was <unchanged | stale>, so a failed answer of the pool passes`;
   `check does not compare proxies when doco-cd's outcome was <unchanged | stale>`; in `proxy-pool.test.js` `readPool rejects with the status
   when the pool answer failed, even if its body states clients`, `... for every kind of failed answer` (404, 500, 503),
   `... when the body of a 200 answer is not JSON`, `... when the pool does not answer within 10 s`, `... when the body of a 200
   answer is <an empty object | an object with left only | clients that is null | clients that is an object | null | an array>`;
   `readPool resolves with no ids for a pool with 0 listed proxies, which is a successful answer`, and the cases of the request
   (`readPool asks the site once, with a cache-busting query and no-cache`, `readPool lists the ids of clients in the order of the answer`).
5. AC-5, every other check still fails (`test/verify-site-watch.test.js`), all guards, the stub pool empty and `before` naming a proxy:
   `check fails on <server version | nginx revision | static files | signalling WebSocket | disk space> with exit 1 while the pool is empty`;
   `handover fails when the slot of the new version stands by while the other serves`;
   `handover fails when the new version does not appear within VERIFY_DEADLINE_MS`;
   `handover ends when the slot of the new version serves and the other stands by` (shows the stub reaches `done`).
6. AC-6, the page check (`test/verify-page.test.js`): todo (on `2862d25` the script throws `the page found 0 proxies`, retries and exits
   1, or prints the old line `No proxy is listed and each proxy ... own stop`):
   `passes and states that the page was not checked when the page found <no proxy and the pool lists none | ... while left names a proxy |
   ... while left has no known shape | no candidate from choose and the pool lists none | no answer of its own (a 503) and the pool lists none>`
   (exit 0, the line `No proxy is listed, so the page was not checked` in the log and in the summary file, no `::error::`, no retry,
   the pool read once);
   `fails with the error of the pool read when the page found no proxy and the pool <answers 502 | answers a body that is not JSON |
   answers a body without clients>` (exit 1, `::error::the page did not become usable: ` with the message of the pool read, retried).
   Guards: `fails when the pool lists proxies while the page found none`;
   `prints no text of a pool answer when the pool lists proxies while the page found none`;
   `passes when the page found a proxy and the picker opens, without reading the pool`;
   `passes when the page was offered candidates by choose and the picker opens`;
   `fails when the page found a proxy and shows an error dialog`; `fails when the page found a proxy and the picker does not open`.
7. AC-7, ids are printed only from `before`, after a fixed prefix, through `printable` (`test/verify-site-watch.test.js`):
   todo `watch prints an id that <is a log command | has a line break> only after a fixed prefix when its proxy is missing` and
   `check prints an id that <is a log command | has a line break> only after a fixed prefix when its proxy is not listed`
   (ids `::error::boom`, `::stop-commands::x` and `a\n::error::boom`, `b\n::stop-commands::x`; no line starts with `::` but the
   `::error::disk space:` of `check`; the escaped id `a\u000a::error::boom` appears after the prefix; on `2862d25` the job fails with
   an `::error::` line); guards `watch prints no text of a pool answer` and `check prints no text of a pool answer` (a hostile id in
   `clients` and in `left` never appears); `proxy-pool.test.js` `printable writes every control character as \uXXXX and keeps the rest
   of the text`, `printable writes the line and paragraph separators as \uXXXX`, `printable turns a value that is not a string into text`.
8. AC-8, the dead code is gone: todo `the module exports get, printable and readPool and nothing else`,
   `readPool returns the listed ids and nothing else, whatever left states`, `no script, workflow or README names the removed evidence,
   rules and variable` (`test/proxy-pool.test.js`), and `nginx-upgrade-required writes <bootstrap=false and nothing else when the nginx
   service is unchanged | bootstrap=true and nothing else when the nginx service changed | bootstrap=false when only the helper image
   changed>` (`test/verify-site-watch.test.js`, a scratch git repository with two commits). The `git grep` and `node --check` commands
   are the reviewer's (2.2, item 5).
9. AC-9, the text states the new rule and not the old (`test/verify-site-watch.test.js`): todo `README states that a missing proxy does
   not fail the deployment in 'How a change reaches the droplet' and in 'Two server slots'`; `the headers of verify-site.mjs and
   verify-page.mjs state that a missing proxy does not fail the deployment`; `the comments of the steps 'Move production and apply' and
   'Page after the deployment' state that a missing proxy does not fail the deployment`; `README, the scripts and main.yml no longer speak
   of an own stop`; `main.yml job checks runs the page check's test file once` (job `checks`, `if: matrix.head`); `main.yml names no step
   after a proxy that left by its own stop`. Guards, unchanged: `README states the rule in 'How a change reaches the droplet' and in 'Two
   server slots'` and `verify-site.mjs and the deploy.mjs header state the rule` (both `applied nothing`), `main.yml runs the site check with
   the deployment's outcome and skips the page check when nothing was applied`, `main.yml job checks runs this test file once`.
   The OpenSpec change and the changeset are the reviewer's checks (2.2, item 5).

Boundary: the empty pool (`{ clients: [] }`) as a successful answer; no proxy connected before (`before` is `[]`) with an empty pool; one
proxy of two missing, and both; a failed answer in each of the three forms; a gap of 25 s against the 20 s allowance and no gap; the
first and the last of the outcome states. Not covered: the whole `watch` of a long deployment (a stub gives a few answers); the
`disk` mode and GHCR (network); the live site (AC-10).

### 2.4 Rules and exit

1. Each test of unwritten behaviour is marked `todo` with its AC id and fails on `2862d25` for the reason given in 2.3.
   `timeout 120 node --test test/proxy-pool.test.js test/verify-site-watch.test.js test/verify-page.test.js` on `2862d25` runs 117 tests
   and exits 0: the 47 marked `todo` fail (AC-1: 8, AC-2: 15, AC-6: 8, AC-7: 4, AC-8: 6, AC-9: 6) and 70 pass. The old two files took 99.5 s together
   (plan, fact 8); these three took 18.0 s.
2. Deterministic: a scratch directory per case, the stub's own answer counter instead of timers, no network beyond `127.0.0.1`, no
   dependence on test order. The `check`, `handover` and failing page cases wait for the script's own 5 s hold or 5 s retry, which
   the cases cannot shorten; they run side by side. The one case that waits on a clock is `readPool rejects when the pool does not
   answer within 10 s`, which is the 10 s of `get`.
3. Every case has a backstop timeout; the child process has the same bound and is killed with SIGKILL.
4. Exit: the three `node --test` steps of job `checks` (task 1.5).

### 2.5 Commits

1. `test(deploy): check missing proxies never fail the deploy, AC-1 to AC-9 #ttv-522` (test writer): the three test files with the new and
   rewritten tests marked `todo`, and this OpenSpec change (`proposal.md`, `tasks.md`; no `specs/` delta). The cases of `2862d25` that
   assert the removed behaviour are rewritten or deleted here: the empty list in `watch`, the allowances of the nginx bootstrap and
   upgrade for an empty list, `check` failing on a missing proxy, the `left` cases and the injection cases through `left`.
2. `fix(deploy): ... #ttv-522` (implementer): tasks 1.1 to 1.8, the unmark patch applied, the tasks ticked. After each commit the three
   `node --test` files pass (Process rule 3).
