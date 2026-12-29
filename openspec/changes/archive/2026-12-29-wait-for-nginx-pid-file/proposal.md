# Proposal: the nginx supervisor waits until nginx has written its PID file

Issue: torrent-tv/meta#588 (found while releasing it; AGENTS.md, "Process" rule 1).

## Why

`scripts/nginx-supervisor.sh` starts nginx with `daemon on` and reads `/var/run/nginx.pid` at once. The starting
process returns right after `fork()`; the master writes the file later (nginx 1.31.6, `src/core/nginx.c`:
`ngx_daemon()` in line 357, `ngx_create_pidfile()` in line 382). When the supervisor is first, it says "nginx master PID
file is missing" and ends, and the container with it.

- The run https://github.com/torrent-tv/infra/actions/runs/52613241251 (attempt 1) failed so in "nginx updates its
  executable without losing the listener", and the release of the server waited for a second attempt.
- Measured 2026-12-29 with the image of that check: 300 starts with one CPU, 0 without the file when the command
  returned; 120 starts with 0.15 CPU, 1 without it.

On the droplet the same start runs whenever the container starts.

## What changes

`scripts/nginx-supervisor.sh`:

1. After the start it waits until the PID file has content, for as long as `pidof nginx` finds a process. (`pgrep -x nginx` finds
   none in the image: its BusyBox compares the first word of the command line, `/usr/sbin/nginx` and then `nginx:`; measured
   2026-12-29 in the image of `docker-compose.yml`.) No time limit is
   needed: a master that fails before it writes the file is gone, and the supervisor then ends as today.
2. A stop asked for during that wait is passed to the master once its number is known.
3. Where it watches the master, a PID file without content counts as one not written yet: a new master creates the file
   first and writes its number after.
4. Before the start it removes a PID file, and one that ends in `.oldbin`, left by an earlier run. A container that was killed
   keeps its files, and the number in them is of a process that is gone: with it the wait of 1 would end at once.

`scripts/nginx-upgrade-required.mjs`: it states `bootstrap=true` also when a file that is mounted into the `nginx` service has
changed, unless the label `cd.doco.deployment.recreate.ignore` of that service names its target. doco-cd recreates the
container for such a file (doco-cd, `internal/docker/compose_project_change.go`, `hasChangedBindMounts`), so the
watcher of the deployment has to allow the 20 s of a recreated nginx, as for a changed service. This change is such a file.
README.md, "Deployment", says which files recreate nginx.

`scripts/check.sh nginx-start` runs the supervisor with the real nginx of `docker-compose.yml` (tests 10 and 11), and
`main.yml` runs it beside `nginx-upgrade`. A stand-in cannot show how the image names its processes.

No event tells of the file to a shell, so the wait asks again each 0.1 s, as the check of the upgrade does each 0.25 s.

## Out of scope

`scripts/nginx-upgrade.sh`, which waits for the new master itself.
