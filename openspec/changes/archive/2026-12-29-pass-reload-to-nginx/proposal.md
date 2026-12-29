# Proposal: a reload of the configuration reaches nginx

Issue: torrent-tv/meta#588 (found while its release was mended; AGENTS.md, "Process" rule 1).

## Why

For a changed file under `nginx/` doco-cd sends `SIGHUP` to the container (label
`cd.doco.deployment.recreate.ignore.signal`). Since 2026-10-26 the first process of the container is
`scripts/nginx-supervisor.sh`, not nginx, and the script has no trap for that signal: the kernel drops it for process 1.
nginx keeps the old configuration, and the deployment fails at the check of the revision. No file under `nginx/` has changed
since 2026-10-06, so no deployment has met it yet.

Measured 2026-12-29 with the image of `docker-compose.yml`: `docker kill -s HUP` to the container, 0 lines "reconfiguring" in
nginx's log; the same signal to the master, "reconfiguring".

## What changes

`scripts/nginx-supervisor.sh` passes `HUP` to the master whose number is in the PID file. One that comes before nginx has
written its number is passed once the number is known: nginx may have read the old file already. The supervisor
goes on watching; a rejected configuration leaves the old one serving, as README.md says.
