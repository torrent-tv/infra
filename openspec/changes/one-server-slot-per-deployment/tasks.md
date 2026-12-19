# Tasks: A deployment changes at most one server slot

Parent: torrent-tv/meta#523. Branch `fix/ttv-523-env-change-one-slot`. Acceptance criteria (AC-1 to AC-14)
are those of the issue body.

## 1. Code

- [ ] 1.1 `scripts/check-slot-change.mjs` (new), as the Decision in design.md says: `<from>..<to>`, merge base,
      `SLOTS = ["server-a", "server-b"]`, `docker compose -f <temporary file> config --hash`, one
      line with `docker compose version --short` first, one
      `::error file=docker-compose.yml::` line when both slots differ, the temporary directory removed in
      `finally`. A header comment in the style of `check-nginx-revision.mjs`.
- [ ] 1.1a Same file, flag `--serving`: when exactly one slot changed, read `${SITE}/healthz` as design.md,
      Decision, says (rules 1 to 3; slot name = service name without `server-`; request shape, 3 s retry,
      10 s timeout and 120 s deadline (`VERIFY_DEADLINE_MS`) as `verify-site.mjs` lines 55-57 and 83, named in a
      comment, not imported). No request when no slot changed or without the flag. Do not edit
      `scripts/verify-site.mjs`.
- [ ] 1.2 `scripts/check.sh`: function `slot_change()` (the body of `revision()` with the new script), the
      subcommand `slot-change`, its words in the usage line and in the header list. Not part of `all`
      (it needs a base commit, like `revision`).
- [ ] 1.3 `main.yml` job `checks`: step `A step changes at most one server slot`
      (`bash scripts/check.sh slot-change "$BASE_SHA" HEAD`) after `A change under nginx/ raises the revision`;
      step `The slot check refuses what it should` (`if: matrix.head`,
      `node --test test/check-slot-change.test.js`) after the step that runs `test/check-yq-install.test.js`.
- [ ] 1.4 `main.yml` job `deploy`: step `The deployment changes at most one server slot`
      (`if: steps.configured.outputs.on == 'true'`) after `Node and npm are the pinned versions` and before
      `Proxies connected before`: `git fetch -q origin +refs/heads/production:refs/remotes/origin/production`,
      then `node scripts/check-slot-change.mjs --serving "refs/remotes/origin/production..$GITHUB_SHA"`.
- [ ] 1.5 `README.md`: "How a change reaches the droplet" items 3 and 4 name the check; "Two server slots" gets
      a subsection "Changing the servers' environment" with the rule, the two pull requests (standby slot
      first), the way out of a refusal (design.md, Risks 1) and why the standby slot goes first (a restarted
      serving slot next to a standby peer serves at once, without a handover; a restarted standby slot takes
      over gracefully) and what the deploy refusal looks like (the two `::error` texts of design.md, Decision); the sentence "doco-cd recreates only that slot" says it is about a release.
- [ ] 1.6 `AGENTS.md`: a Rules bullet beside the nginx revision one, and `slot-change` in the list of checks.
- [ ] 1.7 `docker-compose.yml`: a comment above `x-server-environment` (and `x-server`) that a change there
      reaches both slots and the README section to follow. A comment does not change a hash (fact 2).
- [ ] 1.8 A changeset for `"torrent-tv-infra"` (patch, `.changeset/`, lower-case file name).
- [ ] 1.8a `scripts/handover-verdict.mjs`: when several reports run the pinned `version` (both slots at the same
      version after step 1 of the two-step way), the target is a report whose state is not `standby`, else the first;
      the other verdicts are unchanged (AC-14). `verify-site.mjs` is not edited.
- [ ] 1.9 Remove the `todo` markers of the tests in the commit that makes them pass.

## 2. Test plan

Written by the test writer from the issue body (AC-1 to AC-13) and design.md only; all cases are in
`test/check-slot-change.test.js`, each marked `todo` with its AC id until task 1.9.

### 2.1 Scope and risk

Files in scope and their tests:

1. `scripts/check-slot-change.mjs` (new), comparison (AC-1 to AC-5): high risk. It is the gate that keeps a
   deployment from recreating both slots; too lax repeats the 2026-12-16 outage, too strict stops every
   deployment behind a false refusal (design.md, Risks 1). Every case of 2.3, both sides of each rule.
2. `scripts/check-slot-change.mjs`, `--serving` (AC-9 to AC-13): high risk. It reads the live site before
   the move and must refuse only on evidence: every answer that is not conclusive, and the deadline, are
   cases. A false refusal stalls `production`; a missed one is the outage.
3. `scripts/check.sh` subcommand `slot-change` (AC-5, AC-8): medium risk; the skip rule (empty, all-zero,
   unknown base) and the exit status of the script passing through.
4. `.github/workflows/main.yml` (AC-6, AC-13): medium risk; text checks of the three steps (name, order,
   command, `if:`) and that job `checks` never passes `--serving`.
5. `README.md` and `AGENTS.md` (AC-7): low risk; one text check for each part the issue names. The checks
   read for key words, not for exact sentences, so the wording is the implementer's.

Out of scope, with the reason:

1. `scripts/verify-site.mjs`, `scripts/deploy.mjs`, the watcher steps of `main.yml`: not changed by this
   issue (meta#522 changes them). The new script must not import `verify-site.mjs` or change it: the reviewer
   checks that with `git diff`, a test of it would only mirror the code.
2. Task 1.7 (the comment above `x-server-environment`) and 1.8 (the changeset): neither changes behaviour; a
   comment does not change a hash (design.md, fact 2, shown by the AC-3 comment case); the changeset is
   checked by the `changeset status` step of the pull request run.
3. The constants of `verify-site.mjs` (3 s retry, 10 s request timeout, 120 s default deadline, default
   `SITE`): a case would wait 3 s or 10 s of real time per run or reach the real site. They are read by the
   reviewer against `verify-site.mjs` lines 55-57 and 83. The cases use `SITE` and `VERIFY_DEADLINE_MS`, so
   no case reaches the real site, and they wait for the script's own 3 s retry where a case is about asking again.
4. A secret changed on the host (no commit shows it; the issue's out of scope), the droplet, doco-cd and
   `production`: nothing here touches them.
5. AC-8 as a gate: it is the pass/fail command itself (2.2, item 3); `bash scripts/check.sh all` runs the
   existing workflow checks (`workflow-pins`, `workflow-tokens`, `workflow-refs`) on the new steps, which is
   their coverage. The one test with the tag AC-8 reads the `all)` branch of `check.sh` (no `slot-change` in it).
6. Nothing here touches torrent startup: scratch git repositories, a stub HTTP server on `127.0.0.1`, no
   daemon (`DOCKER_HOST=unix:///nonexistent` in every run) and no real torrent.

### 2.2 Types, levels and commands

1. Integration (`node:test`): the real script as a child process in a scratch git repository (a
   `docker-compose.yml` with `server-a`, `server-b`, an anchor for `x-server` and `x-server-environment`, a
   `helper` and an `nginx` service) with real `docker compose config --hash`; `--serving` cases against a stub
   `GET /healthz` server on `127.0.0.1` (system-picked port), the stub's own request list read after the
   script exited. `node --test test/check-slot-change.test.js`. The lowest level that shows AC-1 to AC-5 and
   AC-9 to AC-13: the verdict is the exit status and the annotation lines the workflow acts on.
2. Integration of `check.sh`: the same file copies `scripts/check.sh` and the script into a scratch repository
   and runs `bash scripts/check.sh slot-change ...` there, with a fake `docker` first on `PATH` where the case
   is about a failing docker.
3. Text (the same file): AC-6, AC-7 and AC-13 read `main.yml`, `check.sh`, README.md and AGENTS.md as text (no
   YAML library, as `test/check-yq-install.test.js` does).
4. Pass/fail command for the change: `bash scripts/check.sh all` and
   `node --test test/check-slot-change.test.js` (infra has no `npm test`); `bash scripts/check.sh
   workflow-selftest` for AC-8.

### 2.3 Case coverage

Fixtures: every case builds a repository of its own (`git init`, `GIT_CONFIG_GLOBAL=/dev/null`). Real history
is used where the issue names it: AC-1 `35565b7^..35565b7`, AC-2 `5c5b9b9^..5c5b9b9`; those two cases skip
when the clone lacks the commit (the release job rewrites main, so a hash can leave a clone) and a scratch
case of the same shape runs anyway.

Positive:
1. AC-1: a move that puts a key into `x-server-environment` (with unrelated files changed too) exits 1 with
   `::error file=docker-compose.yml::` naming `server-a` and `server-b`; `35565b7` the same; the error line says
   `doco-cd`, `both` and `README`; the first output line holds the `docker compose version --short` value.
2. AC-2: `5c5b9b9` exits 0 and names exactly one slot; a key in one slot's own `environment`, or a new image
   of one slot, exits 0 and names that slot (for `server-a` and for `server-b`) and not the other; a key added
   to `x-server-environment` exits 1; the temporary directory (the script's `TMPDIR`) is empty afterwards after
   a pass and after a refusal.
3. AC-3: a comment, a `depends_on` entry in both slots, a file under `nginx/`, an `nginx` image: exit 0 and the
   text `no server slot changes`; an edit of `stop_grace_period` in `x-server`, new images in both slots: exit 1
   naming both; moving a key from one slot's own `environment` into `x-server-environment` (the second pull
   request of the two-step way) exits 0 naming only the other slot.
4. AC-4: `<newer>..<older>` exits 0 with `no server slot changes`; a branch behind main whose own change
   touches one slot exits 0 though main changed both; a base without `docker-compose.yml` exits 0 and says
   `nothing is compared`.
5. AC-5: `check.sh slot-change` with an all-zero, an unknown and an empty base exits 0 with exactly one line
   that holds the word `skip` and never calls docker (a failing docker is first on `PATH`); with a real base it
   passes the range `<base>..<head>` to the script (a two-slot change exits 1; `<head>` defaults to `HEAD` and
   a given `<head>` is used, not `HEAD`); the usage line and the header list the subcommand; `all` does not run it.
6. AC-9: with `server-a` (and with `server-b`) changed and the same slot answering `serving`, `--serving`
   exits 1 with a `::error` line naming the slot and saying it serves; the request is `GET /healthz` with
   `Cache-Control: no-cache` and a non-empty query; after an answer that is not conclusive it asks again and
   refuses on the conclusive one (2 requests).
7. AC-10: for each changed slot, the other slot `serving` or the changed slot `standby` exits 0 with no
   `::error` and no `::warning`, after one request; a 503 and then `standby` passes with no warning (2 requests).
8. AC-11: with `VERIFY_DEADLINE_MS=1`, each of these answers exits 0 with a `::warning::` line holding
   `could not tell which slot serves`, `let through` and a trace of the answer, and no `::error`: a 503 with a
   body that is not JSON; a 503 whose body says the changed slot serves; a 200 that is not JSON; a 200 with no
   `instance`; the other slot `standby`; the other slot `starting`; the changed slot `starting`, `taking-over`,
   `handing-over`, `draining`; a slot named `c`; a stub that does not listen (the error text). With two answers
   (503, then `standby` of the other slot) and the script's `Date.now` moved past the deadline, the warning
   holds the last answer (`standby`), not the first (503).
9. AC-12: with `--serving` and a stub that says the changed slot serves, no request reaches the stub when no
   slot changed, for a superseded `<newer>..<older>` range, and when both slots changed (exit 1 by the other rule).
10. AC-13: without `--serving`, a one-slot change of the slot that serves exits 0 and the stub sees no request
    (for `server-a` and `server-b`).
11. AC-6: in `main.yml`, job `checks` has the step `A step changes at most one server slot` (command
    `bash scripts/check.sh slot-change "$BASE_SHA" HEAD`) after `A change under nginx/ raises the revision`;
    a step that runs `node --test test/check-slot-change.test.js` with `if: matrix.head` after the step that
    runs `test/check-yq-install.test.js`; job `deploy` has the step `The deployment changes at most one server
    slot` (`if: steps.configured.outputs.on == 'true'`) between `Node and npm are the pinned versions` and
    `Proxies connected before`, whose run block fetches `production` and then runs
    `node scripts/check-slot-change.mjs --serving "refs/remotes/origin/production..$GITHUB_SHA"`; the three
    steps stand in that order in the file.
12. AC-7: README "Two server slots" has the subsection `#### Changing the servers' environment` that says
    `at most one server slot`; `stands by`, `first` and `handover`; `two pull requests`, `x-server-environment`
    and `environment` in code; two `::error` texts; `revert`; item 3 of "How a change reaches the droplet"
    holds `slot-change` or `at most one server slot`, and item 4 holds `slot` and `serves`, `serving`,
    `standby` or `stands by`; `AGENTS.md` Rules has a bullet whose bold lead names the `server slot`, and the
    "Deploy path" list holds `slot-change`.

Negative (each states the error or the fallback):
1. AC-5: a range with a commit that does not exist fails and names it (not `nothing is compared`); a failing
   `docker` (all commands, or only `config`) fails with docker's own message and prints no `no server slot
   changes`; `check.sh` with a failing docker exits non-zero with docker's message and prints no skip or pass.
2. AC-4: a branch behind main whose own change touches both slots is refused though main changed one slot.
3. AC-11: the cases listed above; the fallback is exit 0 with the warning, never exit 1.
4. AC-13: `main.yml` job `checks` holds no `--serving`; the deploy step is the only place of `--serving`.

Boundary: both slots against one against none (AC-1, AC-2, AC-3); the superseded range where head equals
base; a base that has no compose file (first commit); empty, all-zero and unknown bases; `server-a` and
`server-b` each as the changed slot in every `--serving` case, so a hard-coded slot fails; an answer that
arrives at the first request against one that needs a second request; the deadline at its smallest and moved
past with a fake clock.

Not covered, with the reason:
1. A request timeout of 10 s and the 3 s retry as numbers: a test would wait that long in real time per case
   (reviewer, against `verify-site.mjs`).
2. The default `SITE` and the default deadline: they would reach the real site or wait 120 s (reviewer).
3. Which answer of several is "last" for a request that fails after an answer: covered for two answers only.
4. A `docker compose` older than the one with `config --hash`: the runner's Compose version is fixed by the
   image; the first output line (AC-1) shows which one ran.
5. Two answers that alternate slots under load: design.md, fact 11, states it is not measured; one conclusive
   answer is the rule and the cases test that rule.

### 2.4 Rules and exit

1. Each new test is marked `todo` with its AC id and fails before the code exists. Command:
   `timeout 120 node --test test/check-slot-change.test.js`. The script is missing, so every case that runs it
   fails on the missing module, and every case of `check.sh` on its usage error (`slot-change` unknown): that
   is not the AC's reason, so the reason was shown against a throw-away implementation outside the worktree
   (the script, `check.sh`, the workflow steps, README and AGENTS text in a copy of this tree): the file passes
   completely against it, and a mutant that breaks only one rule fails the cases of that rule. The text cases
   (AC-6, AC-7, AC-13, AC-8 `all`) fail on the unchanged files with the missing step, subsection or bullet
   named in the assertion message.
2. Deterministic: a scratch directory and repository per case, the stub's own request list instead of timers,
   `settled()` (a round trip to the stub after the script exited) before the list is read, no network beyond
   `127.0.0.1`, no dependence on test order, `DOCKER_HOST` pointing at a socket that does not exist. The cases
   of one `describe` run concurrently; the cases that need the script's own 3 s retry take about 3 s each.
3. Every case has a backstop timeout; the child process has half of it and is killed with SIGKILL.
4. Mutation (test writer only; the mutants and the throw-away implementation live outside the worktree): 94
   mutants of the throw-away script, `check.sh`, `main.yml`, README and AGENTS text, one rule broken in each:
   91 are killed, each by cases of its own AC (for example no merge base: AC-4, AC-5, AC-12; a swallowed
   `config` failure: AC-5; the first answer kept instead of the last: AC-11; `--serving` dropped from the deploy
   step: AC-6, AC-13). 3 survive and are equivalent: `check.sh` also skips an all-zero and an empty base when
   only the `git cat-file` test is left, because neither is a commit, and the Compose version line printed after
   the hashing but before any verdict is still the first line. Two mutants (the `::error` prefix of the serving
   refusal and one of the two `x-server-environment` mentions) survived a first version of the cases; the cases
   were tightened and kill them now.
   Of the 76 cases, 75 fail before the code exists and 1 is a guard (AC-8: `check.sh all` does not run
   `slot-change`; it passes now and fails under the mutant that adds it).
   Run time: 21 s against the throw-away implementation (measured), 8 s without the script.
5. Exit: `bash scripts/check.sh all`, `bash scripts/check.sh workflow-selftest` and
   `node --test test/check-slot-change.test.js` (task 1.3 puts the last one into job `checks`).

### 2.5 Test plan for AC-14 (handover verdict with both slots at one version)

File `test/handover-verdict.test.js` (`node --test`, pure function, no network). Risk, medium: after step 1 of
the two-step way both slots run the pinned version, and the first-found report would fail a correct
deployment with "the slot running <version> stands by" depending on which slot answered first (design.md,
Risks 6). Cases:

1. Both slots run `version`, one serves and one stands by, each slot as the serving one, both Map orders:
   `done` (marked `todo` AC-14; fails today with `standby` when the standing-by slot is first).
2. Both run `version` and both stand by: `standby`; one serves and the other is `starting`: `under-way`.
3. Unchanged verdicts, no `todo` (pass today): the other slot runs an older version and the target serves
   (`done`, both orders) or stands by (`standby`); each of the four handover states in either slot:
   `under-way`; a state that is neither serving nor standing by: `under-way`; no slot at `version`: `absent`;
   one slot reported: `unseen`; the `text` line.
4. Mutation (test writer only, throw-away fix and mutants outside the worktree): 20 mutants of
   `handover-verdict.mjs` (first report kept, standby preferred, no fallback, each verdict check dropped,
   each handover state removed, `text` changed, others); 19 killed, 1 survives and is equivalent (the
   fallback among reports that all stand by takes the last instead of the first: the verdict is `standby`
   either way). Of the 10 cases, 1 fails before task 1.8a and 9 pass today.
