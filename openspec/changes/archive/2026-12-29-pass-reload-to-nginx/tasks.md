# Tasks: a reload of the configuration reaches nginx

One commit, `fix(nginx): pass a reload of the configuration on to nginx #ttv-588`.

- [x] 1. `scripts/nginx-supervisor.sh` (tests 1 to 3).
- [x] 2. A patch changeset; this change archived.

## Tests

`test/nginx-supervisor.test.js`:

1. `HUP` to the supervisor while it watches: the master gets `HUP` once, the supervisor still runs, and a stop ends it with 0.
2. `HUP` during the wait for the PID file: the master gets it once its number is known, and the supervisor still runs.

`test/nginx-supervisor-image.test.js`:

3. A file in the mounted `conf.d` is changed and `docker kill -s HUP` sent to the container: the answer of nginx changes, and the
   container still runs with the same start time.
