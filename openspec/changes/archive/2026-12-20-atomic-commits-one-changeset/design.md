# Design: Every commit of a pull request adds a changeset

Issue: torrent-tv/meta#546. Facts first, each with its anchor, then the analysis. Line numbers
are of `origin/main` at `cab8495` (infra) unless another repository is named. This copy holds the
facts as verified in infra; the proxy copy holds the ones measured there.

## Facts

1. `scripts/check.sh:161-164`: the changeset block (`copies`, `changeset_files`,
   `changeset_problem`, `changeset_format`, `changesets_selftest`) is the same in proxy, server,
   ha-addon and infra; only `CHANGESET_DIR` and `CHANGESET_EMPTY_ALLOWED` differ (proxy, server,
   infra: `.changeset`, `no`; ha-addon: `"$ADDON/.changeset"`, `yes`).
2. `scripts/check.sh:189-193`: `changeset_files <commit>` lists the changeset notes a commit adds
   (`git diff-tree --diff-filter=A --no-renames`, without `README.md` and `config.json`).
   `changeset_format` (228-249) checks only the text of each added changeset.
3. `.github/workflows/main.yml`: the pull request steps of job `checks` are
   `Pull request adds a changeset` (296, `changeset status --since=origin/main`), `Changeset
   checks fail on bad input` (299), `Pull request carries no copy of a commit on main`,
   `Changesets of the pull request are plain text without markers` (308) and `Commits do not
   change an existing changeset` (311); each runs on `github.event_name == 'pull_request' &&
   matrix.head`. The job `plan` (165-193) adds a `Checks of <sha>` leg for every commit of the
   pull request that adds a changeset, besides the head.
4. No workflow of the four repositories sets `core.hooksPath` (`git grep -n hooksPath
   origin/main -- .github` finds nothing in infra; the proxy copy states the same for the others); `dependencies.yml` runs
   `.githooks/commit-msg` by path only. So no hook runs on a push from a workflow.
5. Pushes that are not a pull request, by the release App: `version` (force-push of `main`,
   `main.yml:26`), `dependencies.yml` (one commit per update, each made after `changeset`
   wrote one note, `dependencies.yml:184`, `225`, `250`), the server's `install` job into
   infra (`server/.github/workflows/main.yml:675-677`, one note per commit), and `rebase-prs`
   (`main.yml:427-508`), which replays the commits of each open pull request with
   `git rebase --onto` and force-pushes the branch, so the pull request runs again.
6. Measured 2026-12-20 on this Mac: `.githooks/commit-msg` and the commitlint step's CLI
   (`@commitlint/cli@21.3.0` with `commitlint.config.mjs`, `defaultIgnores: false`) both refuse
   the headers `fixup! fix(x): keep the track #ttv-1`, `squash! ...` and `amend! ...` (exit 1)
   and pass `fix(x): keep the track #ttv-1` (exit 0). So a `fixup!` commit can neither be made
   with the hook on nor reach `main` through `Checks`, and `git rebase --autosquash` cannot be
   the way to fold.
7. Pull request authors of the last 200 pull requests (`gh pr list --state all --limit 200`,
   2026-12-20): `SilentImp` 3 and `app/torrent-tv-implementer` 40 (`gh pr list -R torrent-tv/infra --state all
   --limit 200`). No other bot opens pull requests.
8. Open pull requests of infra (2026-12-20, `gh pr list -R torrent-tv/infra --state open`): none.
9. No test or script of infra reads `openspec/changes/` (`grep -rn "openspec/changes" test scripts`
   finds nothing), so archiving the change cannot change what a test reads.
10. `coordinator/scripts/check-tests-unchanged.sh` compares trees (`git diff --name-only
    <expected> <impl>`); it takes commit names, not branch history.
11. A prototype of the check and the hook in a scratch repository with a bare origin
    (2026-12-20): a branch of a commit without a changeset and one with it, and a merge commit
    were refused; a branch of two commits with one changeset each, a tag push
    and the soft-reset fold of the refused branch passed; a push to a remote whose `main` cannot
    be fetched was refused.
12. The first version of the check passed a commit of only an OpenSpec archive plus a changeset,
    a commit of only a spec plus a changeset, and a commit of changeset files only (one of them
    in a nested `sub/.changeset/`): with the new refusal switched off, three of the new cases fail
    in `changesets-selftest` and three of the 27 tests of
    `test/check-commit-changesets.test.js` fail (2026-12-20). The owner, 2026-12-20: «ты гандон
    случаем не забыл что у нас атомарные комиты? и что блядь никаких отдельных архивов у нас нет».
13. Measured 2026-12-20 (proxy review of the same check): without `-z` git quotes a non-ASCII
    path (`"openspec/specs/\321\201...md"`), the pattern anchored at `openspec/` sees the leading
    quote, and a spec with a non-ASCII name plus a changeset passed. `git diff-tree -z --root -r
    --no-commit-id --no-renames --name-only <commit>` lists every path of a commit, also of a root
    commit, NUL-separated and as is. `awk -v RS='\0'` on this Mac (BSD awk 20200816) reads one
    record out of `a\0b\nc\0` (paragraph mode); `tr '\0' '\001'` then `RS='\001'` reads two, with
    the newline kept inside the second. `RS='\001'` is a single character, which POSIX awk
    defines; CI's awk runs the self-test.
14. Under `set -euo pipefail` the paths go through `tr` and `awk`, no `grep -q` closes a pipe early.

## Decisions

### The check

`commit_changesets <base> <head>` in the shared changeset block:

```bash
commit_changesets() {
  # commit_changesets <base> <head>: every commit of <base>..<head> adds at least one changeset
  # (changeset_files): no commit reaches main without one, and each carries its whole change
  # (../AGENTS.md, "Process" rule 3; torrent-tv/meta#546). A commit whose every path is under
  # openspec/ or a .changeset/ folder fails too: the spec and the archive belong to the commit of
  # the change, never to one of their own. A merge commit fails as a merge: main is linear, so the
  # branch is rebased instead.
  local base=$1 head=$2 status=0 commit count other
  revisions_readable "$base" "$head" || return 1
  while read -r commit; do
    if [ "$(git rev-list --no-walk --count --min-parents=2 "$commit")" -ne 0 ]; then
      echo "::error::$(git log -1 --format='%h %s' "$commit"): is a merge commit; main is linear, rebase instead"
      status=1
      continue
    fi
    count=$(changeset_files "$commit" | grep -c . || true)
    if [ "$count" -eq 0 ]; then
      echo "::error::$(git log -1 --format='%h %s' "$commit"): adds no changeset"
      status=1
      continue
    fi
    # -z: git prints each path as is, NUL-separated, never quoted. tr turns the NUL into \001, a
    # record separator awk reads on macOS (BSD awk reads RS='\0' as paragraph mode) and in GNU awk;
    # a newline inside a path stays inside its record.
    other=$(git diff-tree -z --root -r --no-commit-id --no-renames --name-only "$commit" | tr '\0' '\001' |
      awk -v RS='\001' '$0 !~ /^(openspec\/|(.*\/)?\.changeset\/)/ { n++ } END { print n + 0 }')
    if [ "$other" -eq 0 ]; then
      echo "::error::$(git log -1 --format='%h %s' "$commit"): holds only openspec/ and changeset files; fold it into the commit of the change it belongs to"
      status=1
    fi
  done < <(git rev-list --reverse "$base..$head")
  if [ "$status" -ne 0 ]; then
    echo "Fold the task's work commits into atomic commits, each with its changeset and its OpenSpec files, before the push (../AGENTS.md, \"Process\" rule 3). A merge commit: git rebase --fork-point origin/main. A commit that main already holds under another hash: git fetch origin && git rebase --fork-point origin/main"
  else
    echo "every commit of the pull request adds a changeset"
  fi
  return "$status"
}
```

Dispatcher: `commit-changesets) commit_changesets "${2:-origin/main}" "${3:-HEAD}" ;;`, and
the name in the usage lines (header comment and `*)`).

At least one, as the owner decided (2026-12-20): «коммитов без чернджсета быть не должно». A
commit with more than one changeset passes. What a commit holds, the owner (2026-12-20):
«в одном ПР потенциально может быть несколько атомарных комитов каждый со своим ченджсетом. что должно быть в атомарном комите - используй класическое определение. по сути - одна задача, один комит».
A pull request may hold several such commits, each with its changeset. A commit whose changed paths are all under `openspec/` or under a `.changeset/` folder (any
depth) fails with the remedy "fold it into the commit of the change it belongs to": there is no
separate archive commit and no spec-only commit. One path of any other kind (code, tests, `README.md`)
lets it pass this part. A merge commit is reported as a merge, not as a missing
changeset. An unresolvable base or head (`revisions_readable`, also used by `copies` and
`changeset_format`) fails with an error naming the revision. Why merges fail:
`main` is linear (rule 2) and `version` refuses a range holding a merge commit (`main.yml`).
Why `fixup!`/`squash!` subjects are not checked here: fact 6, the commit-msg hook and the
commitlint step own the header; a second check of it would be a duplicate (rule 6).
`changeset status` stays: it also validates that the changeset names a package of the
workspace, which this check does not.

### The workflow step

In job `checks`, after `Changesets of the pull request are plain text without markers`:

```yaml
      - name: Every commit of the pull request adds a changeset and holds more than openspec/ or changeset files
        if: github.event_name == 'pull_request' && matrix.head
        run: bash scripts/check.sh commit-changesets origin/main "$HEAD_SHA"
```

With every commit adding a changeset, the job `plan` gives every commit of the pull request
its own `Checks of <sha>` leg (fact 3), which proves that each commit passes the full checks
on its own (rule 3). No change to `plan`.

### The hook

`.githooks/pre-push`, the same file in the four repositories, mode 100755, written like
meta's `.githooks/pre-push`:

```sh
#!/bin/sh
# Refuses, before anything is sent, a push of a branch with a commit that adds no changeset
# (torrent-tv/meta#546, OpenSpec change atomic-commits-one-changeset;
# ../AGENTS.md, "Process" rule 3). Checks runs the same check on every pull request and is
# the gate; this is earlier feedback. Branch deletions and tags pass.
# Enabled by core.hooksPath .githooks (meta/scripts/setup-agents.sh). git passes the remote
# name and URL as $1 and $2, and one line per ref on stdin:
#   <local ref> <local sha> <remote ref> <remote sha>
# Every copy changes together.
remote=$1
zeros=0000000000000000000000000000000000000000
main=
status=0
while read -r local_ref local_sha remote_ref remote_sha; do
  case $remote_ref in refs/heads/*) ;; *) continue ;; esac
  [ "$local_sha" = "$zeros" ] && continue
  if [ -z "$main" ]; then
    # Once per push. stdin stays with the ref list: a transport such as ssh would read it.
    if ! out=$(git fetch --quiet "$remote" refs/heads/main 2>&1 </dev/null) || ! main=$(git rev-parse --verify --quiet FETCH_HEAD); then
      echo "pre-push: could not fetch main from $remote${out:+: $out}" >&2
      exit 1
    fi
  fi
  bash scripts/check.sh commit-changesets "$main" "$local_sha" </dev/null >&2 || status=1
done
exit $status
```

It fails closed when `main` of the remote cannot be fetched. It checks the commits the push
would add on top of the remote's current `main`, so a stale local `origin/main` does not
matter. A push to `main` itself is checked like any branch (rulesets refuse it anyway).
`git push --no-verify` is refused for agents by `meta/bots/claude-hook.mjs`.

### What the check does not refuse, and why

1. The release App's `rebase-prs`: no hook runs in a workflow (fact 4). The rebase replays each
   commit with its own changes, so a pull request of atomic commits stays atomic, and the
   pull request run after the App's push passes. A rebase that would bring back a released
   commit is refused by `copies`, as today.
2. `version`, `dependencies.yml` and the server's `install` into infra: push events, on which
   every pull request step is skipped (`if: github.event_name == 'pull_request'`); no hook runs
   (fact 4). Each of their commits adds one changeset anyway (fact 5); the version job's
   rewrite removes the changeset from commits of `main`, which is the base of the range and
   never inside it once a pull request is rebased.
3. Pull requests of other bots: none exist (fact 7). One that appears is held to the same
   rule; it would already fail `changeset status` and `Branch name names a task` today.
4. Tag pushes and branch deletions: the hook skips them; they add no commit.

Nothing is exempted by author or by name: the four cases above never reach the check, or pass it.

### Where folding happens

Role commits (the planner's spec, the test writer's tests, the implementer's code, fixes) are
local work commits; no role pushes before folding. The implementer is the first role that
pushes (`meta/AGENTS.md`, "Roles": it runs `gh pr create`), so before its first push it:

1. Archives the OpenSpec change when this pull request completes it, then runs the full
   pass/fail command (fact 9: tests may read `openspec/changes/`).
2. Writes the changeset of each atomic change.
3. Folds: `git reset --soft "$(git merge-base HEAD origin/main)"`, then one commit per atomic
   change (all staged for one; `git restore --staged .` and `git add <paths>` per change for
   several, in an order where each passes the full pass/fail command), with a message that
   passes `.githooks/commit-msg` (for one change, `-C <its code commit>`).
4. Pushes and opens the pull request.

The folded tree equals the tree that passed the pass/fail command, and
`check-tests-unchanged.sh` compares trees (fact 10), so the coordinator runs it with the
folded head as `<impl-commit>`. Every later push (review fixes, a coordinator's fix, a rebase
after the App's conflict comment) is folded the same way first: on the last commit
`git commit --amend`; on an earlier one, amend that commit on a detached `HEAD` and
`git rebase --onto HEAD <old commit> <branch>`. `fixup!` commits are not a way (fact 6). The
reviewer reviews and approves only folded heads, because no other head is ever pushed.

### Self-test

`changesets_selftest`, on branches from `origin/main` of its scratch repository:

1. `commit-changesets` fails: a commit without a changeset; the role split
   (a spec-only commit followed by a commit with code and a changeset); a merge commit; an
   archive-only commit with a changeset; a spec-only commit with a changeset; a commit of
   changeset files only, one in a nested `.changeset/` folder (`CHANGESET_DIR` set to it); a spec
   with a non-ASCII name plus a changeset.
2. `commit-changesets` passes: two commits, each with code and one changeset; a commit with two; the same branch after it
   is rebased onto a `main` that the version job rewrote (the `rebase-prs` case); a commit with
   code, spec, archive and a changeset; a docs-only commit (`README.md`) with a changeset; a non-ASCII path outside `openspec/` with a
   changeset.
3. The hook, in a clone of a bare origin with `core.hooksPath .githooks` and copies of
   `scripts/check.sh` and `.githooks/pre-push`: refuses the push of the role-split branch and
   leaves the remote branch absent; lets the atomic branch through; lets a branch deletion and
   a tag through; refuses a push to a remote whose `main` cannot be fetched.

### Order across the repositories

One pull request in each of proxy, server, ha-addon and infra, each with its own copy of this
change (this is infra's), then meta's rules last. Meta last because its rule names `commit-changesets` and the
hook, and a sentence that says what code does is checked against that code when written
(rule 3); the four pull requests of this task are folded by their briefs before the rule is
written. Between the merges the changeset block differs across repositories, as in meta#472.
After each merge, an open pull request of role commits in that repository (fact 8: none is open in infra)
fails the new step with the remedy in its message.

## Unknowns

None that the design rests on. The prototype (fact 11) ran on a scratch copy; the self-test of
task 1.2 is the on-demand proof in each repository.
