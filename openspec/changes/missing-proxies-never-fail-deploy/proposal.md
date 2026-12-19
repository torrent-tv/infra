# Proposal: A missing proxy never fails the deployment

Issue: torrent-tv/meta#522 (the deploy checks fail on a proxy that left the pool); the plan is its comment
"Plan 4: missing proxies never fail Deploy". This is the infra part only; the server does not change.

## Why

A deployment does not change the proxies. A proxy reconnects 5 s after any drop (`proxy/services/transport/tunnel-client.js`,
`RECONNECT_DELAY_MS`), media goes over WebRTC directly, and a proxy that stops itself is away for 202 s to 489 s (35 stops
measured in meta#522). A check that fails on a missing proxy therefore fails deployments for events the deployment did not
cause, and Plan 2 (`deploy-checks-excuse-a-proxy-that-stopped`) could only excuse the one cause the server states.

## What changes

- `check` item 5 (`proxies reconnected`), `watch` and `verify-page.mjs` state a missing proxy or an empty list as a report
  line and pass. `check` reads the pool once and does not wait; `verify-page.mjs`, when the page found no proxy and the
  pool lists none, states that the page was not checked and passes at once.
- A failed answer of `/api/proxy-clients/health` (a status that is not 2xx, a timeout, a body that is not JSON, a body
  without `clients`) is a server fault and keeps failing, as do the site, the `/env.js` version, `/_infra/revision`, the
  signalling WebSocket, disk and the handover wait. The allowances that limit failed answers stay: nothing applied
  (`stale`, `unchanged`), the server alone (`solo`) and the 20 s of the nginx bootstrap.
- The `ownStop` code (`isOwnStop`, `ownStops`, `onlyOwnStops`, `unexplained`, `stoppedAlone`, the `left` parsing),
  `NGINX_LIVE_UPGRADE` and the `upgrade` output of `nginx-upgrade-required.mjs` are removed. `readPool` returns `{ ids }`.
- Only ids from the `before` list are printed, each after a fixed prefix and through `printable`; nothing from the pool
  answer is printed.
- `main.yml` (job `checks`), `README.md` and the script headers state the new rule.

## Supersedes

`deploy-checks-excuse-a-proxy-that-stopped` entirely (its `left`/`ownStop` evidence, `unexplained`, `stoppedAlone`, the page-check
excuse), and the proxy parts of `deploy-checks-follow-what-was-applied` (`nothingApplied` no longer excuses missing proxies; it
still excuses failed answers). Archived directories are not edited.

## Out of scope

The server (`left` stays in 0.68.1, unused by infra), the proxy, meta#523, meta#524, and the name `nginx-upgrade-required.mjs`
(renaming it is a separate change).
