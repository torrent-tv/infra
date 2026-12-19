# Tasks: The deploy checks excuse a proxy that stopped itself

Parent: torrent-tv/meta#522, "Plan 2". Branch `fix/ttv-522-excuse-a-proxy-that-stopped`. Acceptance criteria
(AC-7 to AC-13, infra) are those of that plan; AC-1 to AC-6 are the server's and AC-14 and AC-15 are the field checks.

## 1. Code

- [ ] 1.1 `scripts/proxy-pool.mjs`: `readPool(site)` (one GET with the cache-busting of `verify-site.mjs`, the status
      check `proxy health answered <status>`, the listed ids and the own stops), `unexplained(before, pool)`,
      `stoppedAlone(pool)`. Only `ownStop === true` with an integer `code` is evidence; a missing or non-array `left`,
      a non-object entry and any other value are no evidence.
- [ ] 1.2 `scripts/verify-site.mjs`: `proxies()` reads through `readPool` and still returns the ids; `watch` counts an
      answer as empty only when the list is empty and `unexplained(before, pool)` is not empty, counts the explained
      proxies per id and adds `<id> left by its own stop (code <n>), missing from <count>` to the text; `check` entry
      `proxies reconnected` fails on `unexplained` only and prints a line naming the proxies that left by their own stop;
      the header comment states the rule. Nothing from a `left` entry is printed but the integer code of an id of the
      before list.
- [ ] 1.3 `scripts/verify-page.mjs`: import `stoppedAlone`; before the throw on `proxies < 1`, return with a stated line
      (`left by its own stop`) when it holds. The script reads the same endpoint.
- [ ] 1.4 `.github/workflows/main.yml`: a step in job `checks` (`if: matrix.head`, after the step of
      `test/verify-site-watch.test.js`) runs `node --test test/proxy-pool.test.js`; the comments above
      `Move production and apply` and `Page after the deployment` state the rule.
- [ ] 1.5 `README.md` ("How a change reaches the droplet" item 5, "Two server slots") states the rule with the words
      `left by its own stop`, each sentence checked against the scripts.
- [ ] 1.6 A changeset for `"torrent-tv-infra"` (patch, `.changeset/`, lower-case file name).
- [ ] 1.7 Remove the `todo` markers of the tests in the commit that makes them pass.

## 2. Test plan

### 2.1 Scope and risk

Files in scope and their tests:

1. `scripts/verify-site.mjs`, `watch`: high risk. It is the gate of every deployment: too strict fails a deployment
   for a proxy that stopped itself (this issue), too lax lets a deployment that dropped a proxy pass. Cases in
   `test/verify-site-watch.test.js`, on both sides of each rule (AC-7, AC-8, AC-9, AC-12).
2. `scripts/verify-site.mjs`, `check` (`proxies reconnected`) and `proxies`: medium risk (AC-9, AC-10).
3. `scripts/proxy-pool.mjs`: high risk, the one place that decides what counts as evidence. Unit cases in
   `test/proxy-pool.test.js` (AC-11): `readPool`, `unexplained`, `stoppedAlone`, every kind of `left` that is no evidence.
4. `scripts/verify-page.mjs`: low risk here; it needs `playwright` and Chromium, which job `checks` has not, so
   only a text case that it imports and uses `stoppedAlone` (AC-11). The decision itself is `stoppedAlone`, unit tested.
5. `.github/workflows/main.yml`, `README.md`, the changeset and this change (AC-13): documentation and workflow, no
   durable test; see 2.2, item 4.

Out of scope: `deploy.mjs` (no change); `handover` (unchanged); the `disk` mode and GHCR (network); the nginx
allowances and the solo slot combined with an own stop (the own-stop rule only narrows what counts as empty, and the
existing cases pin both allowances); an own stop when the outcome is `stale` or `unchanged` (the idle rule already
excuses them); a proxy that stops itself and is listed again before the end (the answer lists it, nothing in the
rule reads `left` for a listed proxy; `unexplained` has a case for it); the live server and a real stop (AC-14,
AC-15, the field checks of the coordinator). Nothing here touches torrent startup: cases run scripts against a stub
HTTP server on `127.0.0.1`.

### 2.2 Types, levels and commands

1. Integration (`node:test`): the real `verify-site.mjs` as a child process against a stub on `127.0.0.1`
   (system-picked port) that answers `{ clients, left }` from the pool object, a scratch working directory and a
   scratch `GITHUB_OUTPUT`: `node --test test/verify-site-watch.test.js`. The lowest level for AC-7, AC-8, AC-10 and
   AC-12: the verdict is the exit status and the output lines the workflow acts on.
2. Unit (`node:test`): the module with a stub on `127.0.0.1` answering the pool; a pool is only made by `readPool`,
   so the cases do not depend on its shape: `node --test test/proxy-pool.test.js`. The file loads the module with
   `import()`; while the module does not exist each case fails on `scripts/proxy-pool.mjs exports <name>`.
3. Pass/fail command: `bash scripts/check.sh all` with the node test steps of job `checks` (infra has no `npm test`).
4. Checks for the reviewer, not durable `node:test` cases (AC-13), each run once on the pull request:
   1. `yq '.jobs.checks.steps[].run' .github/workflows/main.yml | grep -c 'test/proxy-pool.test.js'` prints 1 (yq at
      the version `bash scripts/check.sh yq-install` installs).
   2. `grep -c 'left by its own stop' README.md` prints at least 2, and `grep -l 'left by its own stop'
      scripts/verify-site.mjs scripts/verify-page.mjs` lists both.
   3. The three files of this change exist and `.changeset/*.md` names `"torrent-tv-infra"`. A test would fail after
      the release deletes the changeset and the change is archived.
   4. `gh pr checks <n> -R torrent-tv/infra` shows `Checks` passed.
   5. `grep -c 'stoppedAlone' scripts/verify-page.mjs` prints at least 2 (also a test case, AC-11).

### 2.3 Case coverage

The stub answers `/healthz` as slot `a` serving (any slot except `solo` makes the watcher strict) and the pool
endpoint with `{ clients }` and, when the case gives one, `left` as given (any JSON value). The first answer lists
the before list; a case then changes the pool, waits for the stub's own count of answers and sends SIGTERM.

Positive (the behaviour the ACs ask for; these carry `todo`):
1. AC-7: `outcome=applied`, `before` = `proxy-1`, pool empty with `left` of an own stop `(1000)`: exit 0, no line
   starting `::error::`, a line starting `during the deployment:` with `proxy-1 left by its own stop (code 1000), missing from`.
   Code `1011` with another proxy listed: the proxy that stayed listed is not named. Two proxies, both own stops
   (codes 1000 and 1011): both stated, exit 0.
2. AC-10: `check`, `DEPLOY_OUTCOME=applied`, `before` = `proxy-1`, pool empty with an own stop: `ok: proxies reconnected`,
   no `::error::proxies reconnected`, a line naming `proxy-1` and `left by its own stop`. The same with one proxy
   listed and the other an own stop.
3. AC-11: `readPool` lists the ids in order, asks once with `verify=<digits>` and `Cache-Control: no-cache`;
   `unexplained` is empty when all are listed, for each own stop (1000, 1011) and when every missing proxy has one;
   `stoppedAlone` is true for an empty list with own stops only (1000, 1011, both together); `verify-page.mjs`
   imports `stoppedAlone` from `./proxy-pool.mjs` and uses it.
4. AC-12: a `left` entry for an id that is not in `before` (id `"x\n::error::injected"` with code `"1000\n::error::"`,
   and a second one with an integer code), next to the own stop of `proxy-1`: the own stop is stated, no line starts with
   `::error::injected`, and `injected` is nowhere in the output. A `left` entry of an id in `before` with a code
   `"1000\n::error::injected"` is ignored: that proxy is the failure, and none of the text is printed.
   No output line of `watch` or `check` starts with text taken from an id or from `left`: the id is printed only after
   a fixed prefix. Ids `::error::boom` and `::stop-commands::x` (a log command) and `"a\n::error::boom"` (a line break
   would start a line of its own) are in `before`, each as an own stop and, for the line break, also as a missing proxy
   without evidence: no output line starts with `::` but the fixed ones (`::error::during the deployment:`,
   `::error::proxies reconnected: not reconnected yet:`, and the `::error::disk space:` of the stub). `check` cannot
   exit 0 on the stub (its disk check fails), so its cases look at the lines, not the status.

Negative (the expected error is stated; these pass on the unchanged script and guard it, so they carry no `todo`):
1. AC-8: `outcome=applied`, `before` = `proxy-1`, pool empty, each of these `left`: absent; `{ code: 1006, ownStop: false }`;
   `{ code: 1012, ownStop: false }`; `ownStop: "true"`; `ownStop: 1`; `ownStop` missing; an entry of `proxy-2`; `[]`; a string; `null`;
   an object keyed by id; the code a string, `1000.5`, or missing. Each: exit 1, a line starting
   `::error::during the deployment:` with a non-zero `empty` count and `proxy-1 missing from`, and no `left by its own stop`.
2. AC-8 (todo, it fails today because the error names both): two proxies before, the list empty, one own stop and one
   without evidence: exit 1, the error has `proxy-2 missing from`, not `proxy-1 missing from`, and states
   `proxy-1 left by its own stop (code 1000)`.
3. AC-9: a failed answer (502) whose body states `left` with an own stop still fails the job with a non-zero
   `failed` count. A proxy missing from a non-empty list with no evidence is stated and does not fail, as before.
4. AC-10: `check` with `applied`, `before` = `proxy-1`, an empty pool and `left` absent, `{ 1006, ownStop: false }`,
   `ownStop: "true"` or an entry of another id: `::error::proxies reconnected: not reconnected yet: proxy-1`, no
   `ok: proxies reconnected`. With two proxies, one listed and the other without evidence: the same error naming
   the second. With two missing, one an own stop: `not reconnected yet: proxy-2` and no `proxy-1` after it (todo).
5. AC-11: `unexplained` names the missing proxy for each kind of `left` of item 1 above; names only the proxies without
   evidence, in the order of the before list; skips entries of `left` that are not objects and still counts valid ones
   (`null`, `5`, a string, an array); a proxy missing from a non-empty list with no evidence is named. `stoppedAlone` is
   false for an empty `left`; for `left` absent, `null`, a string or an object; for any entry with `ownStop: false`
   (alone, or before or after an own stop); for an entry that is not strictly an own stop or has no integer code; for a
   non-empty list. `readPool` rejects with `proxy health answered <status>` for 404, 500, 502 and 503, even when the body states `left`.

Boundary: the empty `left` array; an entry for the only missing proxy and a list of one other; two proxies; the first
and last position of an entry in `left`; the integer codes of the two own stops (1000, 1011) against 1006 and 1012;
`ownStop` true against the string, the number and the absent field. Not covered: a code the server never sends
(a `left` entry is read as the server states it; the code is only printed), the proxy listed again before the end
(see 2.1), the exact wording of the line `check` prints (the plan names only the proxy and the phrase), and `main.yml` or
README text (AC-13, 2.2 item 4).

### 2.4 Rules and exit

1. Each test of unwritten behaviour is marked `todo` with its AC id and fails before the code exists:
   `timeout 115 node --test test/verify-site-watch.test.js test/proxy-pool.test.js` runs 93 tests and exits 0: the 41
   marked `todo` fail (9 in `verify-site-watch.test.js`, 32 in `proxy-pool.test.js`) and 52 pass (the 30 of `origin/main`
   and 22 guards). The marked tests fail for these reasons: AC-7 `1 !== 0` with the `::error::during the deployment:` line in the message (or the missing
   `left by its own stop (code <n>)` while the list is not empty); AC-8 (two proxies) the error names `proxy-1 missing
   from`; AC-10 `::error::proxies reconnected: not reconnected yet: proxy-1` instead of `ok: proxies reconnected`, and
   `proxy-1, proxy-2` instead of `proxy-2`; AC-11 `scripts/proxy-pool.mjs exports readPool` (the module does not
   exist) and no `stoppedAlone` in `verify-page.mjs`; AC-12 the own stop of `proxy-1` is not stated, and a line of `check` or `watch` starts with
   `::error::boom` or `::stop-commands::x` (an id) or with the text after a line break of an id (5 more tests; the `watch` case with a log-command id passes today because its line starts with
   `during the deployment:`, so it is a guard). The 23 unmarked
   guards (AC-8, AC-9, AC-10) pass on the unchanged script, because they describe behaviour the change must keep; each was
   shown to fail under a mutation of a reference implementation. AC-9 is also every case of
   `test/verify-site-watch.test.js` that exists on `origin/main` (30), unchanged.
2. Deterministic: a scratch directory per case, the stub's own answer counter instead of timers, no network beyond
   `127.0.0.1`, no dependence on test order. The `check` cases take about 5 s each: the script holds the signalling
   WebSocket for its own 5 s (`HOLD_MS`), which the cases cannot shorten.
3. Every case has a backstop timeout; the child process has the same bound and is killed with SIGKILL.
4. Exit: `bash scripts/check.sh all`, with the node test steps of job `checks` (task 1.4).
