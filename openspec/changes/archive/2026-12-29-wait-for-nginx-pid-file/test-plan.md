# Test plan

`node --test test/nginx-supervisor.test.js`: the script runs under `/bin/sh` against a stand-in master. The `pidof` first in
`PATH` answers for the argument `nginx` only.

1. PID file written 1 s after the start: the supervisor still runs; a stop gives `QUIT` to the master and exit 0.
2. PID file empty for 1 s, then written: the same.
3. Master ends without writing the file: exit 1, "nginx master PID file is missing".
4. Stop before the file is written: `QUIT` after the number is written, exit 0.
5. Master ends later: exit 1, "nginx master <number> is not running".
6. PID file and `.oldbin` file of an earlier run hold a number no process has; the new PID file comes 1 s after the start: the
   supervisor still runs; a stop gives `QUIT` to the master and exit 0.
7. The PID file is moved to `.oldbin` and an empty one is made, as a live upgrade does: the supervisor still runs for 1.5 s; then
   the file gets the number of another running process, and the supervisor still runs; a stop gives `QUIT` to the master and exit 0.
8. A stop while the wait's `sleep` runs: the wait ends, the stop reaches the master once its number is known, and exit 0.
9. An `.oldbin` file of an earlier run is there, no PID file, and the master ends without writing one: exit 1, "nginx master PID file is missing".

`node --test test/nginx-supervisor-image.test.js`: the script runs with the real nginx, one container for each case.

10. The configuration names another `pid` file; 1.5 s after the start its number is written to `/var/run/nginx.pid`: the container
    runs until then and 1.5 s after, and `docker stop` ends it with 0.
11. The configuration is one nginx rejects: the container ends, and not with 0.

`node --test test/verify-site-watch.test.js`: `nginx-upgrade-required.mjs` on two commits of a scratch repository.

12. Only a file mounted into the `nginx` service changed: `bootstrap=true`.
13. Only a file mounted at a target that the label `cd.doco.deployment.recreate.ignore` names changed: `bootstrap=false`.
14. Only a file mounted into another service changed: `bootstrap=false`.
15. Only a file inside a directory mounted into the `nginx` service changed, the label names no target: `bootstrap=true`.
16. The `nginx` service of this repository's `docker-compose.yml`: each mount from `./` whose target the label `cd.doco.deployment.recreate.ignore` does not name comes before those it names.
