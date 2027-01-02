# Design: CI checks the product; the process is checked where the work is done

Issue: torrent-tv/meta#553. Facts first, each with its anchor (line numbers of this branch's base,
`a3cb3af`), then the decisions. The words of the owner are quoted from the issue.

## Facts

1. `.github/workflows/main.yml`, job `checks` (194-329): the process steps are at 229-317, the
   product steps (`images` 252 to `slot-change` 262, the node tests 284-295) among them. Job
   `plan` (165-192) adds a `Checks of <sha>` leg for each commit that adds a changeset;
   `required` (331) needs `plan`, `checks`, `build` and names no step. The job has
   `permissions: pull-requests: read`; the job `env` `HEAD_SHA` is read only by the dropped steps
   (`BASE_SHA` is read by `revision` and `slot-change`, which stay).
2. `scripts/check.sh:1438`: `all) tools && pins && workflow_pins && workflow_tokens &&
   workflow_refs && commit_msg_bot && images && compose && nginx && nginx_upgrade`.
   `.github/workflows/dependencies.yml` runs `all` on every commit the App prepares (283 and
   294), after `yq-install` (68-69) and `.githooks/commit-msg` (270).
3. `yq` has one kind of user in this repository: `workflow_tokens` (871), `workflow_refs` (1037),
   `commit_msg_bot` (1078) call `yq_pinned`. `git grep -n -w yq -- .github scripts` finds no other
   use. `test/check-yq-install.test.js` is run by the step at 281. The tests
   `test/check-slot-change.test.js:772-777` (order after the yq test step) and the comments of
   `test/verify-site-watch.test.js` (19, 694, 704) name that step.
4. `.githooks/commit-msg` is run by `sh .githooks/commit-msg` (`dependencies.yml:270`);
   `commitlint.config.mjs` is read only by the `commitlint` step (229-248).
5. Package directories (every tracked `package.json`): the root only. `.npmrc` there:
   `save-exact=true`. Missing: none.
6. No test of `.githooks/commit-msg` exists. Each test file runs in its own step of `checks`; infra
   has no `npm test`.
7. `workflow_tokens` is the only check of the `deploy` job's `permissions` (its row in
   `WORKFLOW_PUSHES` is the one exception that uses `GITHUB_TOKEN`); dropping it leaves that
   job unchecked (issue item 3, "nowhere").

## Steps of job `checks`

K = kept, D = dropped. "Words" are the owner's, 2026-12-20.

| Step (`main.yml`) | | Decided by | Check goes to |
|---|---|---|---|
| Commit messages follow Conventional Commits (229) | D | «тогда именование веток и комитов иди и задай в рулсетах» | rulesets: commit header, line length 100 |
| Branch name names a task (249) | D | same | rulesets: branch name |
| Every image is pinned by digest (252), Compose files are valid (254), nginx accepts the configuration (256), nginx updates its executable without losing the listener (258), A change under nginx/ raises the revision (260), A step changes at most one server slot (262) | K | product | |
| Dependencies are pinned exactly (264) | D | «при установке зависимости проверяй а не каждый раз в пайплайне» | agent hook H3 and `.npmrc` `save-exact=true` |
| yq is the pinned version (269) | D | no user left (fact 3); issue item 3, "a step with no remaining user is deleted" | nowhere |
| Workflow tools are pinned exactly (271) | D | «все проверки должны быть в хуках клода и кодекса» | agent hook H4 (on edit of a workflow) |
| The dependency job gives no token to package code ... (273) | D | issue item 3 ("every `The dependency job ...` step") | nowhere (fact 7) |
| The dependency job starts from the tip of main (275) | D | same | nowhere |
| The dependency job refuses a commit message the hook refuses (277) | D | same; the App's own check stays in `dependencies.yml` (item 2) | nowhere (see "The App's commit message") |
| Workflow checks fail on bad input (279) | D | self-test of the three above | nowhere |
| yq-install installs the pinned yq and refuses a wrong digest (281) | D | runs `check-yq-install.test.js`; its subject has no user left | nowhere |
| The slot check refuses what it should (284), The deploy watcher ... (287), The deploy checks read the pool once ... (290), The page check reports an empty pool ... (293) | K | product | |
| Pull request adds a changeset (296) | K | issue item 2 | |
| Changeset checks fail on bad input (299) | D | self-test of the three changeset checks | nowhere |
| Commits without a changeset are refused by the check and the pre-push hook (301) | D | «убери ка нахуй прекомит и препуш хук. все проверки должны быть в хуках клода и кодекса» | agent hook H2 |
| Pull request carries no copy of a commit on main (304) | D | «какой нахер смотрит на майн?!» | nowhere |
| Changesets of the pull request are plain text without markers (311) | D | issue item 3 | agent hook H5 (context on edit, no refusal) |
| Every commit of the pull request adds a changeset and holds more than openspec/ or changeset files (314) | D | «мы должны проверять рабочие подходы определенные на уровне проекта а не эту херь!!!»; «одна задача - один комит»; «убери ка нахуй прекомит и препуш хук. все проверки должны быть в хуках клода и кодекса» | agent hook H2 |
| Commits do not change an existing changeset (317) | D | issue item 3 | nowhere (H2 has no such case) |
| Node and npm are the pinned versions, install (226-228), job `required`, jobs `publish`, `deploy` | K | product / "Required checks" kept | |

## Functions of `check.sh` and their users

Users are found with `git grep -n -w <name> -- scripts .github test`.

| Name (`check.sh`) | Used by | Decision |
|---|---|---|
| `pins` (60) | step, `all` | delete |
| `copies` (178) | step | delete |
| `changeset_format` (241) | step | delete |
| `changeset_files` (202) | `changeset_format`, `commit_changesets` | delete |
| `changeset_problem` (208) | `changeset_format`, `changesets_selftest` | delete |
| `revisions_readable` (166) | `copies`, `changeset_format`, `commit_changesets` | delete |
| `commit_changesets` (265) | step, `.githooks/pre-push`, `test/check-commit-changesets.test.js` | delete |
| `changesets_selftest` (304) | step | delete |
| `yq_install` (617), `YQ_*` constants | steps of `main.yml` and `dependencies.yml`, `check-yq-install.test.js` | delete (fact 3) |
| `yq_pinned` (648) | `workflow_tokens`, `workflow_refs`, `commit_msg_bot` | delete |
| `workflow_pins` (660) | step, `all`, `workflow_selftest` | delete; meta's hook H4 holds its definition of a pin |
| `workflow_tokens` (871), `WORKFLOW_PUSHES`, `DEPENDENCY_TOKEN_STEPS`, `DEPENDENCY_WORKDIR` | step, `all`, `workflow_selftest` | delete |
| `workflow_refs` (1037) | step, `all`, `workflow_selftest` | delete |
| `commit_msg_bot` (1078) | step, `all`, `workflow_selftest` | delete |
| `workflow_selftest` (1156) | step | delete |
| `isolate_git` (140), `expect` (147) | only the self-tests above | delete |
| `CHANGESET_DIR`, `CHANGESET_EMPTY_ALLOWED` | only the changeset functions | delete |
| `tools` (47), `images`, `compose`, `docker_hub_mirror`, `nginx`, `nginx_upgrade`, `revision`, `slot_change` | `all`, steps, `test/check-slot-change.test.js` | keep |

The usage lines in the header and in `*)`, and the dispatcher lines, lose the deleted names;
`all)` becomes `tools && images && compose && nginx && nginx_upgrade`.

Files to delete: `.githooks/commit-msg` (moved), `.githooks/pre-push`, `commitlint.config.mjs`,
`test/check-commit-changesets.test.js`, `test/check-yq-install.test.js`. Files to edit:
`.github/workflows/main.yml`, `.github/workflows/dependencies.yml`, `scripts/check.sh`,
`AGENTS.md` (51-64), `test/check-slot-change.test.js` (772-777, 23) and
`test/verify-site-watch.test.js` (19, 694, 704). Archived OpenSpec changes and CHANGELOG entries
(`CHANGELOG.md:553`) are history.

## Decisions

### The App's commit message

`dependencies.yml`, step "Test every commit, oldest first", checks the message of each commit
the App prepares, because the App bypasses the rulesets (issue item 2). The line
`sh .githooks/commit-msg "$RUNNER_TEMP/commit-msg"` becomes
`sh scripts/commit-msg.sh "$RUNNER_TEMP/commit-msg"`; the file is `.githooks/commit-msg` moved
with `git mv`, rules unchanged. Its header comment drops the sentence about `core.hooksPath` and
the mention of the commitlint step, and says it is run by `dependencies.yml`. The step
`yq-install` before the loop is deleted: after the change `all` reads no workflow.
`commit_msg_bot`, which checked that the loop calls the hook, is deleted; the new
`test/commit-msg.test.js`, run by its own step of `checks`, is the check of the script's rules
(the one named in the issue's AC1).

### `.npmrc`

`.npmrc` has `save-exact=true` (fact 5). The hook H3 relies on it; no change here.

## Unknowns

None that the design rests on. Whether H4 keeps the definition of a pin of `workflow_pins` is
meta's: this repository keeps no copy.
