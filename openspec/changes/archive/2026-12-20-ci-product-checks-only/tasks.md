# Tasks: CI checks the product; the process is checked where the work is done

Parent: torrent-tv/meta#553, infra part. Branch `ci/ttv-553-process-checks`. Proxy, server and ha-addon
have their own copy of this change. The pull request is one atomic commit with one changeset,
this OpenSpec change archived in it.

## Acceptance criteria

The ids are those of the issue. AC2 to AC5 are meta's.

- AC1: none of the dropped steps, subcommands or their tests remain (design, "Steps of job
  `checks`" and "Functions of `check.sh`"); `dependencies.yml` checks each App commit message
  with `scripts/commit-msg.sh`; no `.githooks/`; `.npmrc` holds `save-exact=true`. Check:
  `node --test test/commit-msg.test.js`; `git grep` for each removed name
  (`commit-changesets`, `changeset-format`, `changesets-selftest`, `commit-msg-bot`,
  `workflow-pins`, `workflow-tokens`, `workflow-refs`, `workflow-selftest`, `.githooks`,
  `pre-push`, `hooksPath`, `yq-install`) returns only archived OpenSpec changes and CHANGELOG
  entries.

## 1. Code

- [x] 1.1 `.github/workflows/main.yml`: delete the steps marked D in design, "Steps of job
      `checks`"; keep K. Remove `HEAD_SHA` of the job `env` and the job `permissions`
      `pull-requests: read` with its comment when no step left uses them.
      Add a step `node --test test/commit-msg.test.js` (this repository runs one test file per step).
- [x] 1.2 `scripts/check.sh`: delete the functions, constants, dispatcher lines and usage lines of
      design, "Functions of `check.sh`"; `all)` is `tools && images && compose && nginx && nginx_upgrade`.
- [x] 1.3 `git mv .githooks/commit-msg scripts/commit-msg.sh` (mode 100755, rules unchanged; header
      comment per design, "The App's commit message"); delete `.githooks/pre-push`.
- [x] 1.4 `.github/workflows/dependencies.yml`: run `scripts/commit-msg.sh`; delete the step
      `yq is the pinned version`.
- [x] 1.5 Delete `commitlint.config.mjs`.
- [x] 1.6 Tests (test writer): delete `test/check-commit-changesets.test.js` and `test/check-yq-install.test.js`; edit `test/check-slot-change.test.js` (the case at 772-777 orders its step after the deleted yq test step) and the comments of `test/verify-site-watch.test.js` (19, 694, 704) that name the yq steps; add `test/commit-msg.test.js` for the
      rules of `scripts/commit-msg.sh`.
- [x] 1.7 `.npmrc`: confirm `save-exact=true` (present); no change.
- [x] 1.8 `AGENTS.md` (51-64): say what the code does now.
- [x] 1.9 A changeset for "torrent-tv-infra" (the repository's changeset folder), plain text.
- [x] 1.10 Archive this change in the same commit (it completes it), run the tests of the change
      (`node --test test/commit-msg.test.js` and the edited test files), and fold into one commit
      before the first push.

## 2. Test plan

### 2.1 Scope and risk

1. Files in scope and their tests.
   - `scripts/commit-msg.sh` (the moved `.githooks/commit-msg`, rules unchanged): new `test/commit-msg.test.js`, AC1.
   - Deleted with their subjects (AC1): `test/check-commit-changesets.test.js`, `test/check-yq-install.test.js`.
   - Edited: `test/check-slot-change.test.js`: the case `job checks runs this test file on the head commit, after the yq install test` becomes `... after the slot check step`: it finds the step `A step changes at most one server slot` instead of the deleted yq test step and asserts this file's step comes after it and has `if: matrix.head`; the comment at line 23 loses "as `test/check-yq-install.test.js` does". `test/verify-site-watch.test.js`: the comments at 19, 694 and the message at 704 lose the mention of the yq steps (no behaviour change). No `todo`: both files pass before and after.
2. Out of scope: `test/handover-verdict.test.js`, `test/proxy-pool.test.js`, `test/verify-page.test.js` name no removed check; not changed. `.github/workflows/*.yml`, `scripts/check.sh` and the docs are checked by the `git grep` of AC1 and by the CI run, not by a unit test (a test that reads a workflow for the absence of a step mirrors the deletion). `dependencies.yml` calling `scripts/commit-msg.sh` is checked in review and by the CI run of the App's loop.
3. Depth: low risk (a process script, no torrent startup, no runtime path). Every rule of the former hook is a case: all of part 3.

### 2.2 Types, levels, commands

Unit. The test runs the real script (`sh scripts/commit-msg.sh <file>`) on a scratch text file; no fake, no git, no network, no torrent. Runner: `node --test test/commit-msg.test.js`. The run of the change: `node --test test/commit-msg.test.js`. The AC is checked at this one level.

### 2.3 Cases (`test/commit-msg.test.js`)

Header (`^(feat|fix|perf|refactor|docs|test|build|ci|chore|style|revert)(\([^()]+\))?!?: .+ #ttv-[1-9][0-9]*$`):

1. Accepted: each of the 11 types; a scope; `!` with and without a scope; a body and footer after a blank line; an issue of several digits.
2. Refused (exit 1, stderr `is not <type>(<scope>)!: <subject> #ttv-<issue>`, naming the header): a type not in the list; a capitalised type; no type; no issue suffix; `#ttv-0`; a leading zero; a non-numeric issue; the suffix not at the end; `#12` without `ttv`; an empty scope; no space after the colon; an empty subject (`fix: #ttv-12` and `fix:  #ttv-12`); a merge header, a git revert header and a `fixup!` header (no commit is exempt); an empty message; only comment lines; the header on the second line.
3. Subject: a capital first letter refused; a capital later, and a digit first, accepted; text in backticks, double quotes or single quotes at the start is set aside (a capital inside it is accepted; a capital word after it is refused, one case per quote kind); a subject ending with `.` refused; a `.` inside accepted.
4. Length 100 (boundary: 100 accepted, 101 refused): the header, a body line, a footer line; a refusal prints `a line is longer than 100 characters`.
5. Comments: a `#` line is ignored (a 200-character comment line, a comment line above the header, a comment line that breaks the subject rules); the scissors line (`# ` and 24 dashes, `>8`, 24 dashes) and everything below it is ignored; a line above it is still checked; the same text without the leading `# ` cuts nothing.

Not covered, with the reason: a message without a trailing newline and a final line without a newline (the shell `$(...)` drops trailing newlines before any rule reads the text, so no change of the script makes a test differ); the exact wording of the second stderr line (the list of types), which no rule depends on.

### 2.4 Rules and exit

1. Every new test fails before the code exists, for the reason of AC1: `scripts/commit-msg.sh` is missing, so `sh` exits 127 ("can't open") instead of 0 or 1. All 57 tests carry `{ todo: "AC1" }`; `node --test test/commit-msg.test.js` prints them as `todo`. The unmark patch removes the one `todo` in `const TODO` and the 57 tests run as plain tests.
2. Deterministic: each case writes its own file in a scratch directory under `os.tmpdir()` and removes it; no timer, no network, no git; each run of the script has a timeout.
3. One test one behaviour; each name states it.
4. Mutation: the test writer ran the script copied from `.githooks/commit-msg` with 37 mutants of its rules (type list, each part of the header pattern, the dot rule, the capital rule and each quote kind, the limit 99, 100, 101 and its scope, comment lines, the scissors line and its pattern, the header line, each exit status and message); all are killed.
5. Exit: this repository has no `npm test`; CI runs one test file per step of job `checks`. The exit is `node --test test/commit-msg.test.js`, `node --test test/check-slot-change.test.js` and `node --test test/verify-site-watch.test.js`, with the new step `node --test test/commit-msg.test.js` in job `checks` (task 1.1).
