# Tasks: A deployment changes at most one server slot

Parent: torrent-tv/meta#523. Branch `fix/ttv-523-env-change-one-slot`. Acceptance criteria (AC-1 to AC-13)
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
- [ ] 1.9 Remove the `todo` markers of the tests in the commit that makes them pass.

## 2. Test plan

Written by the test writer.
