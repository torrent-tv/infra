# Proposal: The deploy checks excuse a proxy that left without the server closing its tunnel

Issue: torrent-tv/meta#522 (the deploy checks fail on a proxy that left the pool by itself); the plan is its fourth
comment, "Plan 3". It replaces the evidence rule of `openspec/changes/archive/2026-12-19-deploy-checks-excuse-a-proxy-that-stopped`
(Plan 2). This is the infra part; the server part is `state-who-closed-each-tunnel` in torrent-tv/server.

## Why

Plan 2 excuses a missing proxy only when the server states `ownStop: true` for it, which only the proxy's own close
frame (1000 `shutdown`, 1011 `torrent-worker-ended`) can set. That covers 35 of the 42 restarts measured in 15.8 days.
The other 7 sent no frame (kernel out-of-memory kills, a Docker health-check stall, two unknown) and still fail a
deploy, and no change in the proxy can announce them.

The evidence that matters is who closed the tunnel, and the server owns that. For the current tunnel of each proxy that
left, the server states `cause`: `proxy` (the proxy sent 1000 `shutdown` or 1011 `torrent-worker-ended`), `server`
(this server process started the close) or `lost` (anything else). `left` becomes `[{ id, code, cause }]` and
`ownStop` is removed.

One correction to Plan 2: `lost` is also what nginx's own cuts look like. In a deployment that acts on nginx (the
`nginx` service recreated, the live executable upgrade, a reload after a change under `nginx/`) `lost` is not evidence
and the 20 s allowance of meta#236 rules as before; `proxy` still is. Without this the guard would disappear.

## What changes

- `scripts/proxy-pool.mjs`: `readPool(site, env)` returns the listed ids and the excused proxies. An entry counts only
  when it is an object with a string `id`, an integer `code` and a `cause` strictly equal to a word of the allowlist:
  `proxy` and `lost`, and only `proxy` when any of `NGINX_BOOTSTRAP`, `NGINX_LIVE_UPGRADE`, `NGINX_RELOAD` in `env` is
  `"true"`. `server`, a missing field, any other value, a missing `left` (an old server), the old `ownStop` entry and
  no entry are no evidence: the proxy fails as before. `unexplained(before, pool)` and `leftAlone(pool)` (renamed from
  `stoppedAlone`) keep their meaning over the excused proxies.
- `scripts/nginx-upgrade-required.mjs` writes a third output, `reload`: true when any file under `nginx/` differs
  between `<from>` and `<to>`. `main.yml` passes the three outputs as environment to the steps that apply the
  deployment and check the site and the page.
- `watch`: an excused proxy is stated as `<id> left without the server closing its tunnel (cause <c>, code <n>), missing
  from <count>` and does not fail the job. `check`: `proxies reconnected` passes when every missing proxy is excused and
  prints `proxies reconnected: <id> left without the server closing its tunnel (cause <c>, code <n>) and is not listed
  again; not a failure`. `verify-page.mjs`: with no proxy listed and every proxy the server knows to have left excused,
  it states that the page was not checked and passes. The phrase replaces `left by its own stop` everywhere.
- Nothing from the peer is printed raw: ids only from the before list, after a fixed prefix, through `printable`; the
  code only as an integer; the cause only as the allowlist word that matched.
- Unchanged: failed answers, the `stale` and `unchanged` rules (meta#521), the 20 s allowances for bootstrap and
  upgrade, the solo slot, the modes and arguments of `verify-site.mjs`, the outcome values of `deploy.mjs`.
- `main.yml`: a step in job `checks` runs `node --test test/nginx-upgrade-required.test.js`; the comments above the
  steps state the rule. `README.md` ("How a change reaches the droplet" item 5, "Two server slots") states the rule,
  the nginx exception and the phrase. A changeset for `"torrent-tv-infra"` (patch).

## Out of scope

The server (`cause`, the log line, the carry of departures on `serve`) and the proxy and ha-addon, which do not change.
Residuals of the plan stay: a release that first ships the carry, a proxy that does not follow moves, a restart in a
deployment that acts on nginx as `lost`, a restart in the same window as the old instance dying, and a proxy that dies
with no FIN. No new package; no new number: no window, timer or limit.
