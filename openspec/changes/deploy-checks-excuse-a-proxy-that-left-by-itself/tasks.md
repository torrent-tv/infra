# Tasks: The deploy checks excuse a proxy that left without the server closing its tunnel

Parent: torrent-tv/meta#522, "Plan 3". Branch `fix/ttv-522-excuse-a-proxy-that-left`. Acceptance criteria (AC-22 to
AC-30, infra) are those of that plan; AC-16 to AC-21 are the server's and AC-31 and AC-32 are the field checks. The change
replaces `openspec/changes/archive/2026-12-19-deploy-checks-excuse-a-proxy-that-stopped` (Plan 2).

## 1. Code

- [ ] 1.1 `scripts/proxy-pool.mjs`: `readPool(site, env)` returns the listed ids and the excused proxies. An entry counts
      only when it is an object with a string `id`, an integer `code` and a `cause` strictly equal to a word of the
      allowlist: `proxy` and `lost`, and only `proxy` when any of `NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE`, `NGINX_RELOAD`
      in `env` is `"true"`. The printed cause is the allowlist word that matched. `unexplained(before, pool)` and
      `leftAlone(pool)` (renamed from `stoppedAlone`) work over the excused proxies; the header comment states the rule.
- [ ] 1.2 `scripts/nginx-upgrade-required.mjs`: a third output `reload`, true when any file under `nginx/` differs
      between `<from>` and `<to>` (a file added, deleted or moved out included); `bootstrap` and `upgrade` as before.
- [ ] 1.3 `scripts/verify-site.mjs`: `readPool(SITE, process.env)` in `proxies()`, `check` and `watch`; `watch` states an
      excused proxy as `<id> left without the server closing its tunnel (cause <c>, code <n>), missing from <count>`;
      `check` prints `proxies reconnected: <id> left without the server closing its tunnel (cause <c>, code <n>) and is
      not listed again; not a failure`; ids only from `before`, through `printable`, after a fixed prefix; the header
      comment states the rule and the nginx exception.
- [ ] 1.4 `scripts/verify-page.mjs`: `leftAlone` for `stoppedAlone`, `readPool(SITE, process.env)`, the stated line says
      the proxies left without the server closing its tunnel; the header states the rule.
- [ ] 1.5 `.github/workflows/main.yml`: `NGINX_RELOAD: ${{ steps.nginx.outputs.reload }}` in the env of `Move production
      and apply`, `Site after the deployment` and `Page after the deployment`; a step in job `checks` (`if: matrix.head`)
      runs `node --test test/nginx-upgrade-required.test.js`; the step name of `test/proxy-pool.test.js` and the
      comments above the steps state the rule.
- [ ] 1.6 `README.md` ("How a change reaches the droplet" item 5, "Two server slots") states the rule, the nginx exception
      and the phrase `left without the server closing its tunnel`, each sentence checked against the scripts.
- [ ] 1.7 A changeset for `"torrent-tv-infra"` (patch, `.changeset/`, lower-case file name).
- [ ] 1.8 Remove the `todo` markers of the tests in the commit that makes them pass.

## 2. Test plan

### 2.1 Scope and risk

Files in scope and their tests:

1. `scripts/verify-site.mjs`, `watch`: high risk. It is the gate of every deployment: too strict fails a deployment for a
   proxy that left by itself (this issue), too lax lets a deployment that dropped a proxy pass, in particular one that cut
   tunnels through nginx. `test/verify-site-watch.test.js`, on both sides of each rule (AC-22, AC-23, AC-24, AC-27, AC-28).
2. `scripts/verify-site.mjs`, `check` (`proxies reconnected`) and `proxies`: medium risk (AC-25, AC-28).
3. `scripts/proxy-pool.mjs`: high risk, the one place that decides what counts as evidence. Unit cases in
   `test/proxy-pool.test.js`: `readPool` with `env`, `unexplained`, `leftAlone`, every shape of an entry and of `left`
   that is no evidence, the allowlist and the nginx flags (AC-22, AC-23, AC-24, AC-26).
4. `scripts/nginx-upgrade-required.mjs`: medium risk; it feeds the guard. `test/nginx-upgrade-required.test.js` against a
   scratch git repository (AC-29).
5. `scripts/verify-page.mjs`: low risk here; it needs `playwright` and Chromium, which job `checks` has not, so only
   text cases (it imports and uses `leftAlone`, passes the environment, states the phrase); the decision is `leftAlone`,
   unit tested (AC-26).
6. `.github/workflows/main.yml`: text cases that the three steps get `NGINX_RELOAD` and that job `checks` runs the test of
   the script that writes it (AC-29, AC-30). `README.md`, the changeset and this change: reviewer checks (2.2, item 4).

Out of scope: `deploy.mjs` (no change); `handover` (unchanged); the `disk` mode and GHCR (network); the solo slot combined
with an entry (the entry only narrows what counts as empty, and the existing case pins the solo rule); an entry when the
outcome is `stale` or `unchanged` (the idle rule already excuses them); `reload=true` set by a `from` ref that does not
exist (the plan does not say what the script does, see the ambiguities in the report); the server, the live site and a
real kill (AC-31, AC-32, the field checks of the coordinator). Nothing here touches torrent startup: the cases run scripts
against a stub HTTP server on `127.0.0.1` and a scratch git repository.

### 2.2 Types, levels and commands

1. Integration (`node:test`): the real `verify-site.mjs` as a child process against a stub on `127.0.0.1` (system-picked
   port) that answers `{ clients, left }` from the pool object, a scratch working directory and a scratch `GITHUB_OUTPUT`:
   `node --test test/verify-site-watch.test.js`. The lowest level for AC-22 to AC-25 and AC-27: the verdict is the exit
   status and the output lines the workflow acts on. The `check` cases run side by side (`describe` with `concurrency`)
   because each holds the signalling WebSocket for its own 5 s (`HOLD_MS`).
2. Unit (`node:test`): `proxy-pool.mjs` with a stub on `127.0.0.1` answering the pool, `env` always given; a pool is only
   made by `readPool`, so the cases do not depend on its shape: `node --test test/proxy-pool.test.js`. The file loads the
   module with `import()`; a missing export fails the case that asks for it (`scripts/proxy-pool.mjs exports leftAlone`).
3. Script (`node:test`): `nginx-upgrade-required.mjs` as a child process in a scratch git repository with two commits, no
   git configuration of the machine read: `node --test test/nginx-upgrade-required.test.js`.
4. Pass/fail command: `bash scripts/check.sh all` with the node test steps of job `checks` (infra has no `npm test`).
5. Checks for the reviewer, not durable `node:test` cases, each run once on the pull request:
   1. AC-29: `yq '.jobs.deploy.steps[] | select(.name == "Move production and apply" or .name == "Site after the
      deployment" or .name == "Page after the deployment") | .env' .github/workflows/main.yml | grep -c NGINX_RELOAD`
      prints 3 (also a text case).
   2. AC-30: `yq '.jobs.checks.steps[].run' .github/workflows/main.yml | grep -c 'test/nginx-upgrade-required.test.js'`
      prints 1 (also a text case); `grep -c 'left without the server closing its tunnel' README.md` prints at least 2;
      `grep -rn 'left by its own stop\|ownStop' README.md scripts test .github` prints nothing; the OpenSpec change has
      `proposal.md` and `tasks.md` and names the archived one; `.changeset/*.md` names `"torrent-tv-infra"`;
      `gh pr checks <n> -R torrent-tv/infra` shows `Checks` passed; `gh pr diff <n> -R torrent-tv/infra --name-only`
      lists only files named in the plan.
   3. Each sentence of `README.md` and of the script headers that states the rule is read against `verify-site.mjs`.

   The test files do not contain `ownStop` or `left by its own stop`, so that the grep of item 2 holds: where a case must
   build the old entry (AC-23, AC-25, AC-26) the key is assembled at run time (`["own", "Stop"].join("")`).

### 2.3 Case coverage

The stub answers `/healthz` as slot `a` serving (any slot except `solo` makes the watcher strict) and the pool endpoint
with `{ clients }` and, when the case gives one, `left` as given (any JSON value). The first answer lists the before
list; a case then changes the pool, waits for the stub's own count of answers and sends SIGTERM.

Positive (the behaviour the ACs ask for; these carry `todo`):
1. AC-22: `outcome=applied`, `before` = `proxy-1`, pool empty, `left` an entry with cause `proxy` (code 1000) or `lost`
   (code 1006): exit 0, no line starting `::error::`, a line starting `during the deployment:` with
   `proxy-1 left without the server closing its tunnel (cause <c>, code <n>), missing from <count>`, the count between 3 and
   the number of answers. Another proxy listed (cause `proxy`, code 1011): the proxy that stayed listed is not named. Two
   proxies, `proxy` and `lost`: both stated. `unexplained` is empty for each such entry, for the codes 1000 and 1011 of
   `proxy`, for `lost` with any code, and when every missing proxy has one; it skips entries that are not objects and still
   counts the valid ones.
2. AC-23 (the cases that fail today): the old entry of the previous field with no `cause` is no evidence; two proxies
   gone, one with cause `proxy` and one without evidence (or `lost` and `server`): the error names only the second and
   states the first; `unexplained` names only the proxies without evidence, in the order of the before list.
3. AC-24: for each of `NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE`, `NGINX_RELOAD` set to `true`, an entry with cause `proxy`
   is excused (for the first two even beyond the 20 s of the allowance); two proxies gone with `NGINX_RELOAD=true`, one
   `proxy` and one `lost`: the error names only the second; with the three flags `false` an entry with cause `lost` is
   excused; unit: `lost` is excused for `{}`, all `"false"`, `""`, `"1"`, `"TRUE"`, `"true "`, `"yes"` and an unrelated
   variable, so only the exact word `true` counts.
4. AC-25: `check`, `DEPLOY_OUTCOME=applied`, `before` = `proxy-1`, pool empty, cause `proxy` or `lost`:
   `ok: proxies reconnected` and the exact line `proxies reconnected: proxy-1 left without the server closing its tunnel
   (cause <c>, code <n>) and is not listed again; not a failure`. One proxy listed and the other with an entry: the same.
   Two proxies gone, one with an entry: `not reconnected yet: proxy-2`, the other absent from the error. Cause `proxy`
   with `NGINX_RELOAD=true`, and `lost` with the three flags `false`: passes. The old entry: fails.
5. AC-26: `leftAlone` is true for an empty list with entries of cause `proxy` or `lost` only (alone, several together, and
   `proxy` entries with each flag true), and for `lost` when no flag is exactly `true`. The page script imports and uses
   `leftAlone`, reads the pool with `process.env`, and states the phrase.
6. AC-27: entries whose id is not in `before` (id `"x\n::error::injected"` with cause `lost`, `proxy`, a cause or a code
   with a line break) beside the entry of `proxy-1`: that entry is stated, no line starts with `::error::injected` and
   `injected` is nowhere in the output; an entry of an id of `before` whose cause or code holds a log command is ignored
   and that proxy is the failure, none of the text printed; the cause is printed only as `proxy` or `lost`, the code
   only as an integer, no other field of the entry (a `reason`, a `message`); ids `::error::boom` and
   `::stop-commands::x` and ids with a line break, in `watch` and in `check`, are printed after a fixed prefix.
7. AC-29: `reload` is true for a file under `nginx/` changed, added, deleted, added in a subdirectory, moved out of
   `nginx/` and moved into it; false for no change, a change outside `nginx/`, a directory or file whose name only begins
   with `nginx`, only the compose file changed, and the same commit twice; with the compose file changed too, the three
   outputs are as the compose file and the files say. Text: the three steps get `NGINX_RELOAD`; job `checks` runs the
   test file once with `if: matrix.head` (AC-29, AC-30).

Negative (the expected error is stated; these pass on the unchanged script and guard it, so they carry no `todo`):
1. AC-23: `outcome=applied`, `before` = `proxy-1`, pool empty, each of these `left`: absent (an old server); an entry with
   cause `server` (code 1012, and code 1000); the cause missing, `"Proxy"`, `"LOST"`, `"lost "`, `1`, `["lost"]`, `null`, an
   unknown word, one holding a line break and a log command; the code a string, `1006.5`, missing, one holding a line
   break; an entry of `proxy-2`; `[]`; a string; `null`; an object keyed by id. Each: exit 1, a line starting
   `::error::during the deployment:` with a non-zero `empty` count and `proxy-1 missing from`, and no phrase. `unexplained`
   names the missing proxy for the same shapes, and also for an id that is missing or a number.
2. AC-24: with `NGINX_BOOTSTRAP=true` or `NGINX_LIVE_UPGRADE=true` an entry with cause `lost` gives the verdicts of the
   existing cases: within 20 s exit 0 with the allowance sentence and no phrase, beyond 20 s exit 1; with
   `NGINX_RELOAD=true` an empty list fails and names `proxy-1`. Unit: `lost` is named for each flag alone, for all three,
   and for one `true` with the other two `false`.
3. AC-25: `check` with `applied` and a pool without evidence (left absent, cause `server`, cause `"Proxy"`, code a string,
   another id), and `lost` with each flag: `::error::proxies reconnected: not reconnected yet: proxy-1`, no
   `ok: proxies reconnected`; with one proxy listed and another without evidence the same naming the second.
4. AC-26: `leftAlone` is false for an empty `left`; for `left` absent, `null`, a string or an object; for any entry of
   cause `server` (alone, before or after a valid one); for an entry of a wrong shape, alone or after a valid one; for a
   non-empty list; for `lost` with each flag, alone or with a `proxy` entry.
5. AC-28: a failed answer (502) whose body states an excusing entry still fails the job with a non-zero `failed` count;
   a proxy missing from a non-empty list with no evidence is stated and does not fail, as before; `proxies` prints the
   listed ids as a JSON array when the answer states `left`; `readPool` rejects with `proxy health answered <status>`
   for 404, 500, 502 and 503, even when the body states `left`, asks once with `verify=<digits>` and `no-cache`, and lists
   the ids in the order of the answer. Every case of `test/verify-site-watch.test.js` that exists on `origin/main` and is
   not listed in 2.4, item 2, passes unchanged.
6. AC-29: `bootstrap` is true and `upgrade` false when only the `nginx` service changed, the reverse for `nginx-upgrade`,
   both false for a change outside the two services or only in a comment; the script says which service changed; it runs
   without `GITHUB_OUTPUT` and refuses to run without two refs.

Boundary: the empty `left`; an entry for the only missing proxy and a list of one other; two proxies; the first and last
position of an entry in `left`; the codes 1000 and 1011 of `proxy`; `lost` with 1006, 1001, 1000 and 1005; cause `proxy`
and `lost` against each wrong spelling; each flag alone, together, and the value `true` against `false`, empty, `1`,
`TRUE` and `true `; a file in `nginx/` against one in a directory whose name only begins with `nginx`.
Not covered: the proxy listed again before the end of the watch (the answer lists it and nothing in the rule reads `left`
for a listed proxy; `unexplained` has a case for it); a `reload` with a `from` ref that does not exist; a combination of
`reload` with the other two flags in `watch` (the three flags are read by one function, tested alone and together in the
unit cases); the exact wording of the stdout line `nginx-upgrade-required.mjs` prints for `reload`; README text (2.2, item 5).

### 2.4 Rules and exit

1. Each test of unwritten behaviour is marked `todo` with its AC id and fails before the code exists:
   `timeout 170 node --test test/verify-site-watch.test.js test/proxy-pool.test.js test/nginx-upgrade-required.test.js`
   runs 179 tests and exits 0: 113 pass and the 66 marked `todo` fail. Per AC (file): AC-22 4 (`proxy-pool`) and 4
   (`verify-site-watch`); AC-23 2 and 3; AC-24 4 and 5; AC-25 7 (watch); AC-26 16 (`proxy-pool`); AC-27 7 (watch); AC-29 12
   (`nginx-upgrade-required`) and 1 (watch); AC-30 1 (watch). The marked tests fail for these reasons: the watcher
   exits 1 with `::error::during the deployment: ... empty` or states no phrase (AC-22, AC-23, AC-24, AC-27); `check`
   prints `::error::proxies reconnected: not reconnected yet: proxy-1` instead of `ok: proxies reconnected` (AC-25);
   `unexplained` names the proxy that has an entry (AC-22, AC-23, AC-24); `scripts/proxy-pool.mjs exports leftAlone`, no
   `leftAlone` in `verify-page.mjs` (AC-26); no `reload=` line in the output file (AC-29); no `NGINX_RELOAD` in the step, no
   step for the test file (AC-29, AC-30). The unmarked guards pass on the unchanged scripts, because they describe
   behaviour the change must keep (a failure stays a failure); each rule they pin was shown to fail under a mutation of a
   reference implementation.
2. Cases of the previous change that this one changes: in `test/verify-site-watch.test.js` the cases after the marker
   comment `A proxy that stopped itself` are rewritten (the cases above it are untouched): every entry of `ownStop` becomes
   `cause`; `left holds code 1006 with ownStop false` now excuses (watch and `check`), `1012` is now cause `server`; the
   entries `ownStop` the string `true`, the number `1`, missing, and a code that is a string, not an integer, missing, become
   wrong shapes of `cause` and `code` and still fail; the phrase `left by its own stop` becomes the new one. In
   `test/proxy-pool.test.js` the same, and `stoppedAlone` is `leftAlone`; the three cases of the page script text are
   rewritten.
3. Deterministic: a scratch directory per case, the stub's own answer counter instead of timers, the fake clock instead of
   waiting for 20 s, a scratch git repository, no network beyond `127.0.0.1`, no dependence on test order.
4. Every case has a backstop timeout; the child process has the same bound and is killed with SIGKILL.
5. Exit: `bash scripts/check.sh all`, with the node test steps of job `checks` (task 1.5).
