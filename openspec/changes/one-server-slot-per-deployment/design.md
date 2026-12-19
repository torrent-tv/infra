# Design: A deployment changes at most one server slot

Issue: torrent-tv/meta#523. Facts first (measured or read, each with its anchor), then the analysis.

## Facts

"Scratch" is a throw-away stack made for this issue: Compose project `ttv523-scratch`, two services
`server-a` and `server-b` that share an environment anchor and run `nginx:1.30.6-alpine3.24` with a shell
loop (4 s before the health check passes, like a slot that has to start), a local git repository on branch
`production`, and the pinned doco-cd image `ghcr.io/kimdre/doco-cd:0.133.2@sha256:8ca3cf67...c3975`
(its digest equals the one in `host/doco-cd/docker-compose.yml:21`) polling that repository over
`file://` every 10 s (`POLL_CONFIG`; the lowest interval doco-cd accepts, measured:
`poll interval too low: must be at least 10s`). Docker 29.10.2 (Docker Desktop 4.103.0, linux/arm64),
`docker compose` v5.8.1 on the CLI. Times are from `docker events` (`timeNano`) of the containers of the
project, relative to the first event. The scratch stack is removed after the measurement.

1. Read, doco-cd 0.133.2 `internal/docker/compose_deploy.go`: one `service.Create(ctx, project,
   createOpts)` (line 239) for the whole project with `Recreate: diverged` (lines 42, 180-184), then one
   `service.Start` (line 268). `wiki/docs/Deploy-Settings.md` lists no setting that orders or batches the
   recreate of services.
2. Read, Compose 5.7.0 `internal/confighash/hash.go` lines 162-178: the config hash of a service, which is
   what `diverged` compares, leaves out `build`, `pull_policy`, `scale`, `deploy.replicas`, `depends_on`
   and `profiles`; `environment` is in it.
3. Read, doco-cd `internal/docker/compose_change.go:66-69`: `cd.doco.deployment.recreate.ignore` takes
   `configs`, `secrets`, `bindMounts`, `volumes` and no other scope. Measured: with the label
   `{environment: []}` the deployment failed with `server-b's ignoreCfg is err: ignore config is invalid,
   environment is not supported`.
4. Measured, shared environment changed in one commit (the 2026-12-16 case): both old containers die
   within 20 ms (`server-a` 105 ms, `server-b` 125 ms), both new ones start within 91 ms (315 ms, 406 ms),
   healthy at 4394 ms and 4475 ms. For 4.3 s no instance runs.
5. Measured, `server-b` with `depends_on: server-a: condition: service_healthy` and the same change: old
   `server-a` dies at 66 ms, old `server-b` at 211 ms, new `server-a` starts at 300 ms and is healthy at
   4400 ms, new `server-b` starts at 4900 ms. The dependency orders the starts only: both old containers
   are gone before any new one starts, because `Create` stops and replaces every diverged container before
   `Start` runs (fact 1). Adding the `depends_on` entry alone recreated nothing (no event; the hashes
   `3d91fc1b`/`7ef9b031` before and after), as fact 2 says.
6. Measured, one slot per deployment: a key added to `server-b`'s own `environment` recreates only
   `server-b` (die at 78 ms, healthy at 4249 ms; `server-a` has no event). The next commit moves that key
   into the anchor and removes it from `server-b`: only `server-a` is recreated (die at 73 ms, healthy at
   4251 ms); `server-b`'s hash stays `97fef6ce`, so its merged environment is unchanged. Two such commits
   made inside one poll window are one deployment and recreate both slots (die at 75 ms and 242 ms, first
   start at 355 ms).
7. Measured, `docker compose -f <file> config --hash server-a,server-b` prints `<service> <hash>`; the
   `server-a` value `1db684ce...` equals the label `com.docker.compose.config-hash` of the running
   scratch container, it reproduces every result of facts 4 to 6, and it runs without a reachable Docker
   daemon (`DOCKER_HOST=unix:///nonexistent`, exit 0).
8. Measured on infra history (`git log origin/main -- docker-compose.yml`, the newest 40 commits that have a
   parent file, `config --hash` at the commit and at its parent): both slots differ in exactly one commit,
   35565b7 (`server-a` `ccad120e` to `6f6df657`, `server-b` `d673f45d` to `8a217a0f`); the server releases
   `chore(deploy): run server 0.67.x` change one slot.
9. Read, `.github/workflows/main.yml` job `deploy` (concurrency group `production`, `queue: max`) and
   `scripts/deploy.mjs`: a run deploys the head commit of its push, and production moves to that commit
   (`git push origin <sha>:refs/heads/production`), which is the whole change since the last move: a push
   of several commits (a pull request merged by rebase, a dependency run) is one move, and so is a run whose
   predecessor never moved `production`. `isAncestor(sha, production)` makes a superseded run `stale`.
10. Read, server `services/instance-role.js` `decideOnPeer` (torrent-tv/server, `origin/main`): an instance that
    starts next to a serving peer takes over from it (a graceful handover) only when
    `compareVersions(self.version, peer.version) >= 0`, otherwise it stands by; one that starts next to a
    standby peer serves at once, with no handover. Inference, not measured: a restart of the serving slot
    closes its tunnels, so the proxies reconnect (README "Two server slots": a proxy that does not follow moves
    is missing for its 5 s reconnect delay). Not measured: a real handover of two slots restarted by an
    environment change was not run. Consequence: the standby slot normally holds the older version (a release
    is written into it, takes over, and the previous version stays behind), so restarting it with only a new
    environment would leave it standing by and the roles would not swap; its `image` has to be set to the
    image the serving slot runs, which makes the versions equal.
11. Read, how the repository reads which slot serves: `scripts/verify-site.mjs` `handover()` asks
    `GET ${SITE}/healthz` (`SITE` defaults to `https://webauth.courses`, line 55) every `RETRY_MS` (3 s, line 57)
    through nginx, keeps the latest `{ slot: body.instance.slot, state: body.instance.state }` of each slot
    that answered, and ends its wait after `DEADLINE_MS` (120 s, `VERIFY_DEADLINE_MS`, line 56); a request
    timeout of 10 s is in `get` (line 83). The states are `starting`, `standby`, `taking-over`, `serving`,
    `handing-over`, `draining` (`scripts/handover-verdict.mjs`). nginx sends a request to either slot, so
    one answer names one slot; consecutive answers do not alternate under load (stated by the coordinator of this issue from the meta#521
    plan; not re-measured here), which is
    why the rule below needs only one conclusive answer, not both slots. `verify-site.mjs` runs its mode at
    import and exports nothing, so a new script cannot reuse `get`; and meta#522 changes that file.

## Analysis

The cause is not the anchor. Any one `production` move that changes both slots' hashes stops both and starts
both, and doco-cd cannot be asked to do otherwise (facts 1 to 5). What does work is a move that changes one
slot (fact 6), and that is also what a release does (fact 8). The rule to keep is therefore: one move of
`production`, at most one slot.

Alternatives:

1. Serialise with `depends_on` conditions in Compose: rejected, fact 5 (the starts are ordered, the stops are
   not; the gap is the same 4 s).
2. A doco-cd label or setting: none exists (facts 1 and 3).
3. Two doco-cd deployments, one per slot: not measured. It splits the project `infra`, whose volume and
   network names `docker-compose.yml` keeps stable, and each deployment's `remove_orphans` would remove the
   other's containers; the cost is out of proportion.
4. Deploy tooling that applies the environment change in two steps by itself. A synthetic commit that only
   `production` holds breaks `deploy.mjs` (a `production` that main does not contain "has diverged; a person
   has to decide"). Walking the commits between `production` and the head needs apply, verify and handover
   wait once per step in one job, which means new code in `deploy.mjs`, `verify-site.mjs` and `main.yml`
   (the last two are changed by meta#522 at the same time). Not chosen; a follow-up if the rule below proves
   too costly in practice.
5. Remove the anchor and write the environment twice: rejected, a commit can still change both blocks.
6. A CI refusal of a move that changes both slots, with the two-step way written down: chosen. Cost: an
   environment change is two pull requests, and the person picks the slot that stands by.

## Decision

`scripts/check-slot-change.mjs <from>..<to>`:

1. The base is `git merge-base <from> <to>`. A `to` that `production` already contains has itself as merge
   base and compares equal; a pull request that is behind main is compared with where it forked.
2. For the base and for `to`: `git show <commit>:docker-compose.yml` into a new temporary directory, then
   `docker compose -f <dir>/docker-compose.yml config --hash server-a,server-b`. A file that does not exist
   at the base: print that nothing is compared and exit 0 (a first commit). A `docker` failure fails the
   check with its own message (`check.sh compose` reports a broken file).
3. A slot changes when its hash differs. Both slots changed: `::error file=docker-compose.yml::` that says
   both slots change between the two commits, that doco-cd then recreates both at once, which leaves the
   site without a server (meta#523), and where the two-step way is written (README "Two server slots").
   Otherwise print which slot changed (or that none did) and exit 0.
4. Because the hash is the one doco-cd's `diverged` uses (facts 2 and 7), a comment, a `depends_on` entry or
   a change under `nginx/` does not count, and an edit of `x-server`, `x-server-environment`, a slot's
   `image` or its `environment` does.

`check.sh slot-change <base> [<head>]` skips when `<base>` is empty, all zeros or not a commit, as `revision`
does (a first push, `workflow_dispatch`). `main.yml`: the step in `checks` uses `$BASE_SHA` and `HEAD` (a push
is compared from the commit before it, a pull request from its base) and gives early feedback; the step in
`deploy` compares `production` with `$GITHUB_SHA` and is the one that guarantees the rule, since `production`
can be behind main (fact 9). It runs before "Proxies connected before" and "Deliver the secrets", so a refused
move touches nothing on the droplet.

Standby first, in the same script, only with the flag `--serving` (the `deploy` step; the `checks` step has no
route to the site and does not pass it). When exactly one slot S changed, the script asks `${SITE}/healthz`
(`SITE` as in `verify-site.mjs`, default `https://webauth.courses`) with the same request shape as `get`
(`Cache-Control: no-cache`, a cache-busting query, 10 s timeout) every 3 s and reads
`{ instance: { slot, state } }` of each answer, until one answer is conclusive:

1. The answer names S and says `serving`: refuse, exit 1, `::error file=docker-compose.yml::` that this move
   changes `<S>`, which serves now, that doco-cd would restart it without a handover, and that the slot that
   stands by has to change first (README "Changing the servers' environment").
2. The answer names S and says `standby`, or names the other slot and says `serving`: S does not serve; print it
   and exit 0.
3. Any other answer (the other slot standing by, `starting`, `taking-over`, `handing-over`, `draining`, a slot
   name that is not `a` or `b`, no `instance`, a status that is not 200, a body that is not JSON, no answer) is
   not conclusive: ask again. After `VERIFY_DEADLINE_MS` (default 120 000, the repository's own deadline in
   `verify-site.mjs:56`) with no conclusive answer, let the move through: `::warning::` that it could not tell
   which slot serves and that the move was let through, with the last answer or error, exit 0. The step
   refuses only on evidence: nothing proved that the changed slot serves, and when no slot serves there is
   nothing to interrupt.

The slot name of a service is its name without `server-` (`server-b` is slot `b`), the value of its
`SERVER_SLOT` in `docker-compose.yml`. When no slot changes the script does not ask at all (a move that changes
nothing, a superseded run). The numbers 3 s, 10 s and 120 s are those of `verify-site.mjs` (fact 11); the script
carries a comment naming that file, and does not import it.

The two-step way, for README: pull request 1 changes the slot that stands by only (`/healthz` names the slot
that answers and serves, and its `version`; the other one stands by): the new value in that slot's own
`environment`, after the `<<` merge, so the slot's own entry wins, and its `image` line set to the image the
serving slot runs, so that the versions are equal and the restarted slot takes over (fact 10: `>= 0`; with an
older version it would stand by and no handover would happen). When its deploy job has ended (the handover has
swapped the roles), pull request 2 moves the value into `x-server-environment` and deletes the slot's own
entry: the merged environment of the slot that serves does not change, the other slot, now standing by,
restarts and, at the same version, takes over (fact 6). Read from source (fact 10), not measured: a real
handover of two slots after an environment change was not run. The README says why the standby slot goes
first (fact 10) and shows the refusal, so a person who picked the serving slot knows the way out: revert,
then start with the other slot.

## Risks

1. A refused move blocks the deploys behind it: every later run compares `production` with a head that still
   contains the refused change. Way out, for README: a commit on main that reverts the change of the second
   slot (a move then changes at most one slot), then the two pull requests. Frequency: 1 of 40 commits (fact 8).
2. The slot order is enforced at the deploy step, from `/healthz` read right before the move. Roles change only
   when a server release hands over, and a release also passes the serial `deploy` job (concurrency group
   `production`), so that reading is the state the move is applied on. What remains is the time from writing the
   pull request to its deploy: a release in between swaps the roles, the move is refused after main holds the
   commit, and `production` waits for a revert (Risk 1's way out). When `/healthz` cannot be read (no answer,
   a status that is not 200, bad JSON, no `instance`, only transitional states) the step lets the move through
   with a warning, so the cost is a missed refusal. Accepted: a deploy is the repair for a site that is down,
   and a transient error must not stall the release pipeline; the wait is bounded by the repository's own 120 s.
3. A server release is written into the standby slot when it is installed; if it lands while an environment step
   is deploying, the move could change both slots and is refused, with the same way out.
4. `config --hash` needs a Compose that has the flag; every run prints `docker compose version --short`, and the check
   fails (never passes) when the command does not answer.
5. Secrets are interpolated from the host's environment, so a changed secret value recreates both slots without
   a commit that shows it; out of scope (proposal).
6. Read from `scripts/handover-verdict.mjs`: with both slots at the same version, as after step 1 of the two-step
   way, `handoverVerdict` takes the first report whose `version` equals the pinned one, so the slot that stands by
   can be named the target and the handover wait fails with "the slot running <version> stands by while the other
   serves", depending on which slot answered `/healthz` first. `handover-verdict.mjs` is not `verify-site.mjs`
   (meta#522 does not change it). Resolved in this change by AC-14: among the reports of the pinned version the one
   that does not stand by is the target.
