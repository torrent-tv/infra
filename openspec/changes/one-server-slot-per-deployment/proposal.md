# Proposal: A deployment changes at most one server slot

Issue: torrent-tv/meta#523 (a shared server environment change recreates both server slots at once).
Read from their tags, nothing copied: `github.com/kimdre/doco-cd` v0.133.2 (the pinned version) and
`github.com/docker/compose` v5.7.0 (the version its `go.mod` requires).

## Why

On 2026-12-16 infra commit 35565b7 (`SERVER_PUBLIC_HOST` added to `x-server-environment`, run 49873328803)
made doco-cd recreate `server-a` and `server-b` at the same instant: both processes got SIGTERM at
18:35:22.433 and 18:35:22.435 UTC, nginx logged `no live upstreams` from 18:35:22.45 to 18:35:28.97, the
proxy-list route answered 502 for 6.5 s and the proxy was off the pool for 10.4 s
(`droplet-2026-12-16-1830-1842.log`, meta#521 plan comment, facts 11 and 12). README "Two server slots"
says a release writes one slot and doco-cd recreates only that slot; an environment change cannot follow
that, because both slots take their environment from the one anchor `x-server-environment`.

Root cause: nothing in the repository or in CI limits a deployment step to one slot, and doco-cd has no
way to recreate two diverged services one after the other (design.md, facts 1 to 6: measured on a
scratch stack with doco-cd 0.133.2 and read in its source). Whatever one `production` move changes in
both slots is stopped together and started together.

## What changes

- `scripts/check-slot-change.mjs` (new): for `<from>..<to>` it prints each slot's Compose config hash
  (`docker compose config --hash server-a,server-b`, the hash doco-cd's recreate decision rests on) at the
  merge base of the two commits and at `<to>`, and fails when both slots differ.
- `scripts/check.sh`: subcommand `slot-change <base> [<head>]`, the way `revision` wraps
  `check-nginx-revision.mjs`.
- `main.yml`: job `checks` runs `check.sh slot-change "$BASE_SHA" HEAD` and
  `node --test test/check-slot-change.test.js`; job `deploy` runs the same script with
  `--serving` on `production..$GITHUB_SHA` before it touches the droplet: it also reads `/healthz` and refuses
  a move whose one changed slot is the one that serves, so an environment change starts with the slot that
  stands by.
- `README.md` ("Two server slots", "How a change reaches the droplet") and `AGENTS.md` (Rules): the rule,
  why standby first, the refusal's text, the two-step way to change the environment (standby slot first, then the other) and the way out when
  the deploy job refuses. `docker-compose.yml` gets a comment above `x-server-environment` pointing to it.

## Out of scope

- Making the deploy job apply an environment change in two steps by itself (synthetic commits, or a walk
  over the commits between `production` and the head): design.md, "Alternatives".
- A change of a secret value: the secrets are interpolated from the host (`${TMDB_READ_TOKEN:-}` and the
  like), so they are not in any commit; the check cannot see them.
- The proxy's 3 min 13 s start-up, the answer time of `/healthz` under the watcher's load, and the
  watcher's allowances (meta#521 and meta#522); `verify-site.mjs` is not touched.
