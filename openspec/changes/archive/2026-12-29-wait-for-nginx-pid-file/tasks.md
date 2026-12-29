# Tasks: the nginx supervisor waits until nginx has written its PID file

One commit, `fix(nginx): wait until nginx has written its PID file #ttv-588`.

- [x] 1. `scripts/nginx-supervisor.sh` (tests 1 to 9).
- [x] 2. A step in `main.yml`, job `checks`, runs the test file, beside those of the other test files.
- [x] 3. `scripts/nginx-upgrade-required.mjs` and README.md (tests 12 to 14).
- [x] 4. `nginx-start` in `scripts/check.sh` and its step in `main.yml` (tests 10 and 11).
- [x] 5. A patch changeset; this change archived.

## Tests

`test/nginx-supervisor.test.js`, `node:test`. Each case copies the script to a scratch directory with `/usr/sbin/nginx` and
`/var/run/nginx.pid` replaced by paths in it. The stand-in for nginx starts a process of its own in the background, named
`nginx`, and returns at once; that process writes the PID file when the case says. Docker and the real nginx are not used.

1. The PID file comes 1 s after the start: the supervisor still runs, and ends with 0 after a stop.
2. The file is there but has no content for 1 s: the same.
3. The master ends before it writes the file: the supervisor ends with 1 and says that the PID file is missing.
4. A stop during the wait: the master gets `QUIT` once its number is known, and the supervisor ends with 0.
5. The master ends later: the supervisor ends with 1 and names it, as today.
6. A PID file and an `.oldbin` file of an earlier run, with a number no process has, are there before the start, and the new
   PID file comes 1 s later: the supervisor still runs, and ends with 0 after a stop.
7. A live upgrade moves the PID file to `.oldbin` and makes an empty one: the supervisor still runs through it, and a stop ends it with 0.
8. A stop while the wait's `sleep` runs: the stop reaches the master once its number is known, and the supervisor ends with 0.
9. An `.oldbin` file of an earlier run is there with no PID file, and the master ends without writing one: the supervisor ends with 1 and says that the PID file is missing.

Test 3 on a computer where another `nginx` runs needs the search to see the stand-in only: the case puts a `pidof` of its own
first in `PATH`; it answers for the argument `nginx` only.

`test/nginx-supervisor-image.test.js`, `node:test`, with Docker and the image of the service `nginx` in `docker-compose.yml`, or
the one of `NGINX_IMAGE`. Each case runs a container of its own with the supervisor as its entrypoint and removes it at the end.

10. nginx runs with a configuration whose `pid` is another file, and 1.5 s after the start its number is written to
    `/var/run/nginx.pid`: until then and after it the container runs, and `docker stop` ends it with 0.
11. nginx ends at once, on a configuration it rejects: the container ends, and not with 0.

`test/verify-site-watch.test.js`, beside the cases of `nginx-upgrade-required.mjs`:

12. A mounted file of the `nginx` service changed and `docker-compose.yml` did not: `bootstrap=true`.
13. The changed file is mounted at a target that the label names: `bootstrap=false`.
14. A changed file that is mounted into another service only: `bootstrap=false`.
