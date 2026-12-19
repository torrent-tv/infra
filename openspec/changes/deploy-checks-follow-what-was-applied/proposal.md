# Proposal: The deploy checks follow what the deployment applied

Issue: torrent-tv/meta#521 (infra Deploy fails on proxies missing from answers while the deployment is unchanged).

## Why

Run 50489756612 failed at `verify-site.mjs watch` with `274 answers in 29.3 s: 0 failed, 127 empty;
... missing from 127`, while doco-cd answered `skipped (deployment skipped)` and `deploy.mjs` wrote
`outcome=unchanged`: the deployment touched no server slot and no nginx. The only proxy had left the pool
because Home Assistant's Supervisor stopped its add-on container to update it; the proxy closed its own
tunnel ("this proxy is stopping") and connected again 201.8 s later.

Root cause: the deploy gate holds the deployment responsible for the proxy list although the deployment's
own verdict says it applied nothing. The pool has two writers, the deployment (server handover or restart,
nginx) and each proxy's own life; from outside a missing proxy looks the same whoever caused it, and the
watcher does not use the one statement it has about the deployment, doco-cd's verdict (`outcome`).
The post-deploy checks have the same dependency: `check` fails when a proxy listed before is not listed
again, and `verify-page.mjs` fails when the page finds no proxy.

## What changes

- The outcomes `stale` and `unchanged` of `scripts/deploy.mjs` apply nothing; `applied` and `unknown`
  do. `verify-site.mjs` reads the outcome from `DEPLOY_OUTCOME`, else from the last `outcome=` line of
  the file named by `GITHUB_OUTPUT`; without either it is unknown.
- `watch`: when nothing was applied it states what it saw and does not fail on failed answers or an
  empty list (`::warning::` when there were problems, with the sentence
  `doco-cd applied nothing, so this is not a failure`). The nginx allowances and the solo case keep
  their meaning.
- `check`: `proxies reconnected` passes without comparing when nothing was applied, and says so.
- `main.yml`: step `Site after the deployment` gets `DEPLOY_OUTCOME` from `steps.deploy.outputs.outcome`;
  step `Page after the deployment` does not run for `unchanged` (it needs a listed proxy; nothing applied,
  so no page changed); the comment above `Move production and apply` says the failure holds only when
  something was applied; job `checks` runs `node --test test/verify-site-watch.test.js`.
- `README.md` ("How a change reaches the droplet" item 5 and "Two server slots") and the header of
  `scripts/deploy.mjs` state the rule.

## Out of scope

A deployment that applied something while a proxy restarts at the same moment still fails the job
(from outside the two cannot be told apart; the fix would be a server change). The run of 2026-12-16
(both server slots recreated at once by a change of the shared environment), the proxy's 3 min 13 s
start-up before it connects, and why slot b answers `/healthz` late under the watcher's load each need
their own issue. `deploy.mjs` outputs and exit codes, `handover`, the nginx allowances and the 120 s
deadline are unchanged.
