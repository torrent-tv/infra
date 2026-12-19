# Proposal: The deploy checks excuse a proxy that stopped itself

Issue: torrent-tv/meta#522 (the deploy checks fail on a proxy that left the pool by its own stop); the plan is its
second comment, "Plan 2". This is the infra part; the server part is `state-how-each-tunnel-closed` in
torrent-tv/server.

## Why

A proxy that is stopped (the Home Assistant Supervisor restarting its add-on, SIGINT, SIGTERM) closes its own
tunnel with `close(1000, "shutdown")`, or with `close(1011, "torrent-worker-ended")` when the torrent worker ended,
and is absent from the pool for 202 s to 489 s before it connects again. When that happens while a deployment
applied something, the checks cannot tell it from a proxy the deployment dropped: `verify-site.mjs watch` counts
every answer with an empty list as a problem and fails the job, `check` fails `proxies reconnected`, and
`verify-page.mjs` throws when the page finds no proxy and retries for 120 s.

The infra scripts read ids only. The server (`state-how-each-tunnel-closed`) will state in
`/api/proxy-clients/health` how each proxy's current tunnel closed: `left: [{ id, code, ownStop }]`, with
`ownStop` true only for the two closes above. Infra can then excuse exactly those proxies and keep failing on
every other loss.

## What changes

- New `scripts/proxy-pool.mjs`, read by all three scripts: `readPool(site)` makes the one GET (cache-busted as
  `verify-site.mjs` does) and returns the listed ids and the own stops; `unexplained(before, pool)` returns the
  proxies of the before list that are not listed and have no own stop; `stoppedAlone(pool)` is true when no proxy
  is listed, `left` is not empty and every entry is an own stop. Only `ownStop === true` with an integer `code`
  counts; a missing `left`, a `left` that is not an array and any other value are no evidence.
- `watch`: an answer counts as empty only when the list is empty and a proxy of the before list is missing without
  evidence. A proxy with evidence is stated as `<id> left by its own stop (code <n>), missing from <count>` and
  does not fail the job. Failed answers, the nginx allowances, `stale` and `unchanged` keep their meaning.
- `check`: `proxies reconnected` passes when every missing proxy has the evidence, and says so; otherwise it fails
  as before.
- `verify-page.mjs`: when the pool is empty and `stoppedAlone(pool)` holds, it states that the page cannot be checked
  while the proxies are away and does not fail.
- Only ids of the before list and integer codes are printed, an id only after a fixed prefix and with no line break
  of its own (an id such as `::error::boom` would otherwise start a GitHub Actions log command); the close `reason` and any other text of a `left` entry
  never reach the output.
- `main.yml`: job `checks` runs `node --test test/proxy-pool.test.js`; the comments above `Move production and apply`
  and `Page after the deployment` state the rule. `README.md` ("How a change reaches the droplet" item 5 and
  "Two server slots") and the header of `verify-site.mjs` state it. A changeset for `"torrent-tv-infra"` (patch).

## Out of scope

The server change and the proxy (no change in the proxy or the add-on). A proxy that left with any other close
(server restart 1012, network loss 1006, an nginx upgrade, both slots recreated), a restart without a close frame, and
a proxy that stops itself during the server's own handover while another instance serves afterwards (the serving
instance has no record) fail as before. The proxy's own absence of 202 s to 489 s (meta#524), the recreation of both
slots by the shared environment (meta#523) and the `unchanged` re-run behaviour of meta#521 are not changed.
`deploy.mjs` keeps its outcome values and `verify-site.mjs` its modes and arguments. No new package.
