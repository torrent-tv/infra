# Test plan

`node --test test/nginx-supervisor.test.js`: the script runs under `/bin/sh` against a stand-in master, which notes each
`SIGHUP` it gets.

1. `HUP` to the supervisor while it watches: the master gets it once, the supervisor still runs, and a stop ends it with 0.
2. `HUP` during the wait for the PID file: the master gets it once, after it has written its number, the supervisor still runs,
   and a stop ends it with 0.

`node --test test/nginx-supervisor-image.test.js`: the script runs with the real nginx.

3. A file in the mounted `conf.d` is changed and `docker kill -s HUP` sent to the container: the answer of nginx changes, and the
   container still runs with the same start time.
