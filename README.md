# torrent-tv infra

Docker Compose infrastructure for running the `torrent-tv` server on a VPS: nginx as the reverse proxy and the server, applied on the droplet by [doco-cd](https://github.com/kimdre/doco-cd) from the `production` branch after CI has checked it.

## Stack

| Service | Image | Role |
|---------|-------|------|
| `server-a`, `server-b` | `ghcr.io/torrent-tv/server:<version>@<digest>` | Node.js app — proxy registry + WebRTC signalling + frontend; two slots, one serves (see [Two server slots](#two-server-slots)) |
| `nginx` | `nginx:alpine@<digest>` | Reverse proxy on port 80; serves static files directly |
| `doco-cd` | `ghcr.io/kimdre/doco-cd:<version>@<digest>` | Separate compose project (`host/doco-cd/`); applies this repository's `production` branch |

Every image is pinned by tag and digest, so `docker-compose.yml` says exactly what runs. HTTPS termination is handled by **Cloudflare** (orange cloud proxy) — no Let's Encrypt or Certbot needed on the droplet.

## Architecture

```mermaid
graph TB
  subgraph Internet
    Browser["Browser"]
    HA["Home Assistant\n(torrent-tv-proxy add-on)"]
    CF["Cloudflare\n(HTTPS termination)"]
  end

  subgraph VPS["VPS (DigitalOcean Droplet)"]
    direction TB
    NGINX["nginx :80\n(reverse proxy)"]
    SERVER["server-a :8080\n(Node.js, serving)"]
    STANDBY["server-b :8080\n(Node.js, standby)"]
    DOCO["doco-cd\n(applies production)"]
    VOL[("torrent-tv-server-static\nDocker volume")]
    GHCR["ghcr.io\n(container registry)"]
  end

  Browser -->|"HTTPS :443"| CF
  CF -->|"HTTP :80"| NGINX

  NGINX -->|"static files\n(JS, CSS, HTML)"| VOL
  NGINX -->|"API + /ws/"| SERVER
  NGINX -.->|"503: the other slot"| STANDBY
  STANDBY <-->|"/internal/hand-over\nat a release"| SERVER
  SERVER --- VOL

  HA -->|"WebSocket /ws/proxy-tunnel\n(persistent tunnel)"| NGINX
  Browser -->|"WebSocket /ws/browser-signal\n(WebRTC signalling)"| NGINX

  GH["GitHub\n(production branch)"]
  GH -->|"signed webhook after checks\n+ poll every 5 min"| DOCO
  DOCO -->|"docker compose up\n(the slot not serving)"| STANDBY
  DOCO -->|"files in place + SIGHUP"| NGINX
  GHCR -->|"pinned images"| DOCO

  Browser <-->|"P2P WebRTC data channel\n(STUN, direct to HA)"| HA
```

## Request Flow

```mermaid
sequenceDiagram
  participant B as Browser
  participant CF as Cloudflare
  participant NX as nginx :80
  participant SV as server :8080
  participant HA as HA Proxy add-on

  Note over B,HA: Static assets
  B->>CF: GET /app.js
  CF->>NX: HTTP GET
  NX->>NX: try_files → volume
  NX-->>B: file from volume (nginx, no Node hit)

  Note over B,HA: API request
  B->>CF: POST /api/proxy-clients/choose
  CF->>NX: HTTP GET
  NX->>SV: proxy_pass @node
  SV->>HA: health-request via tunnel WS
  HA-->>SV: health-response
  SV-->>B: JSON

  Note over B,HA: WebRTC signalling
  B->>CF: WebSocket /ws/browser-signal
  CF->>NX: Upgrade: websocket
  NX->>SV: proxy_pass /ws/ (upgrade headers set)
  SV-->>B: { type: "session", sessionId }
  B->>SV: SDP offer → forwarded to HA via tunnel
  HA->>SV: SDP answer → forwarded to B via /ws/

  Note over B,HA: P2P streaming (bypasses server entirely)
  B<-->HA: WebRTC data channel
```

## Directory Layout

```
infra/
├── docker-compose.yml           # the production stack: server + nginx + shared volume
├── docker-compose.local.yml     # dev overlay: build server from ../server source
├── .doco-cd.yaml                # how doco-cd applies this repository (production branch)
├── package.json                 # the version of this repository and the release tools
├── .changeset/                  # pending changesets and the changesets configuration
├── host/doco-cd/                # doco-cd itself, applied by hand
├── host/logs/                   # rsyslog rule and rotation for the log files, installed by hand
├── prod.sh                      # apply by hand when doco-cd is not available
├── scripts/                     # deploy, site and page checks, compose and nginx checks, digest updates
└── nginx/
    ├── webauth.courses.conf     # server block for the production domain
    ├── revision.common          # /_infra/revision: raised with every nginx change
    └── compression.common       # shared gzip settings (included by server blocks)
```

On the droplet this repository is cloned at `/websites/infra` (doco-cd's own
compose file is applied from there); doco-cd keeps its data in
`/websites/doco-cd`.

## Deploy

### How a change reaches the droplet

1. A commit lands on `main`: a pull request merged by rebase, the daily
   `Dependencies` run (alerts, updates, digests), or a server release, whose
   `install` job writes the new server version and digest into
   `docker-compose.yml`. The last two push as the `torrent-tv-release` app, with no
   pull request.
2. The `version` job runs first. A commit that still holds a changeset file is
   rewritten in place with its version and changelog entry (`package.json` starts
   at 0.0.0), and `main` is force-pushed with a lease. That push starts the next
   run, which finds nothing to version and goes on. See
   [Versions and releases](#versions-and-releases).
3. CI checks the commit: commit headers, branch name, workflows, exact
   dependency versions, every image pinned by digest, `docker compose config`,
   `nginx -t` in the pinned nginx image, nginx's live executable upgrade, and that
   a change under `nginx/` raised the revision in `nginx/revision.common`, and that
   the change changes at most one server slot (`slot-change`, see
   [Changing the servers' environment](#changing-the-servers-environment))
   (`scripts/check.sh`). A pull request also has to add a changeset.
4. The serial `deploy` job (one at a time, queued) first checks the move from
   `production` to the commit: it refuses a move that changes both server slots,
   and a move that changes the one slot that serves, which it reads from
   `GET /healthz` (`scripts/check-slot-change.mjs --serving`). Nothing on the droplet is
   touched before that. It then moves `production` to the
   commit without force — a commit `production` already contains is skipped as
   superseded — and sends doco-cd a signed webhook for that commit through
   `https://webauth.courses/_deploy/`. doco-cd deploys the commit the webhook
   names; its poll every five minutes deploys the head of `production`. A commit
   that still needed a version is never deployed, so `production` moves forward
   only.
5. CI follows the deployment run until doco-cd reports it, then checks the site
   from outside: static files, `/env.js` reports the pinned server version,
   `/_infra/revision` equals the committed revision (nginx accepted the new
   configuration on SIGHUP), the signalling WebSocket opens, every proxy connected
   before is back, the droplet has room for the next server image (see
   [Disk space](#disk-space)); and a headless browser checks the page lists proxies
   and shows the file picker. No torrent is involved. When `deploy.mjs` reports
   `stale` (`production` already went past this commit), only the watcher runs
   and it states what it saw; the site and page checks do not run. When it
   reports `unchanged` (doco-cd skipped the deployment the webhook asked for,
   because its poll applied the commit first or an earlier attempt of this run
   applied it), doco-cd applied nothing in this run: the watcher states
   what it saw and does not fail, `proxies reconnected` is skipped and says so,
   the other site checks run, and the page check does not, as it needs a listed proxy.
   A proxy that is missing because it left without the server closing its tunnel
   is not a failure either: `/api/proxy-clients/health` states who closed the
   current tunnel of each proxy that left as `left: [{ id, code, cause }]`, and
   `cause` is `proxy` (the proxy sent its own close), `server` (the server closed
   it) or `lost` (anything else). A missing proxy with an integer `code` and
   `cause` `proxy` or `lost` is such a proxy. The watcher and `proxies
   reconnected` state it and do not fail on it, and the page check, when no proxy
   is listed and every proxy in `left` is such a proxy, states that the page was
   not checked and passes (a proxy that restarted by itself was away for 202 s to
   489 s in the 35 stops measured in torrent-tv/meta#522, longer than the 120 s
   the checks wait). When the deployment acts on nginx (the `nginx` service or its
   helper image changes, or a file under `nginx/` does: `bootstrap`, `upgrade` and
   `reload` of `scripts/nginx-upgrade-required.mjs`), only `proxy` counts, because
   nginx's own cuts of a tunnel look like `lost`, and the 20 s allowances below
   rule the rest. A proxy that is missing without that statement (an older server
   states no `left`, or `cause` is `server` or anything else) fails as before.

### Versions and releases

infra's `package.json` holds the version of this repository (private, never
published) and the tools that release it. Each pull request adds a changeset
(`npx changeset`); each commit that adds one gets its own version, amended into it
on `main` after the merge by the `version` job. `publish` then tags `v<version>`
(`changeset git-tag`) and creates the GitHub Release from the changelog section.
After a rewrite, `rebase-prs` rebases every open pull request onto `main`. The
rules, the states of a commit and the blockers:
[`openspec/changes/archive/2026-11-11-release-with-changesets/design.md`](openspec/changes/archive/2026-11-11-release-with-changesets/design.md).

### Rules on `main`

Three rulesets cover this repository's branches. The files in `torrent-tv/meta`
own the facts below; this section links to them and does not copy them.

1. [`main: no deletion, linear history`](https://github.com/torrent-tv/meta/blob/main/rulesets/main-linear.json):
   `main` cannot be deleted and holds no merge commit. It has no bypass actor.
2. [`main: reviewed pull request, no force push`](https://github.com/torrent-tv/meta/blob/main/rulesets/main-reviewed.json):
   a change reaches `main` only through a pull request merged by rebase, with the
   required status checks `Required checks` (GitHub Actions) and `agent-review`
   (a commit status set by the reviewer App), and `main` is not force-pushed.
   The release App `torrent-tv-release` (id 5178045) bypasses this ruleset, so it
   can force-push `main` after a merge and push dependency and server-install
   commits without a pull request (see [Versions and releases](#versions-and-releases)).
   It still meets the first ruleset.
3. `production: forward only` (ruleset 24427483, no file in meta): `production`
   cannot be deleted or force-pushed, which the `deploy` job relies on.

Design and rollout:
[`openspec/changes/linear-main-reviewed-prs/`](https://github.com/torrent-tv/meta/tree/main/openspec/changes/linear-main-reviewed-prs)
in `torrent-tv/meta` (torrent-tv/meta#328).

### Dependencies

`.github/workflows/dependencies.yml` runs daily and does the following, with no
pull request. It raises each open Dependabot alert to its first patched version,
applies patch and minor updates of the npm tools, moves each pinned image to the
digest its tag points to now, runs `scripts/check.sh all` on every commit it
prepares, and pushes the commits that passed. An alert that cannot be fixed, and
a doco-cd release newer than the pinned one, keep the run red; an alert that does
not apply is dismissed in Dependabot with a reason.

### Two server slots

The proxy registry and the browsers' signalling sockets live in the memory of
one server process, so only one server serves at a time. It runs in two slots,
`server-a` and `server-b` (torrent-tv/meta#94):

1. A server release writes its image into the slot that is not serving, or, when
   no slot is known to serve, into the one that names the older version (the
   `install` job of the server's `main.yml`). doco-cd recreates only that slot,
   because a release changes the image of that slot alone; a change of the
   environment both slots share does not follow this (see
   [Changing the servers' environment](#changing-the-servers-environment)).
2. The new instance asks the serving one, over `/internal/hand-over` on the
   Docker network, to hand over. The serving one stops accepting proxy tunnels
   and asks every proxy that follows moves (proxy 2.91.0 and later) to open a
   second connection; nginx sends that connection to the new instance.
3. When each of those proxies has arrived, the new instance serves: it opens the
   server cache and points `current` in the static volume at its own copy of
   the page. The old one stops accepting pages and new signalling sockets,
   finishes the signalling already under way (until its newest signalling
   socket is as old as the page's 30 s connect deadline), closes its tunnels and
   stands by.
4. nginx sends every request to either slot and, when the slot answers 503, to
   the other one, so a connecting page always reaches the slot that serves.

The standby slot is one idle process, about 80 MB. A proxy older than 2.91.0 does
not follow moves: it is reconnected when the old instance closes its tunnel, and
is missing from the list for its 5 s reconnect delay. `GET /healthz` names the
slot and its state (`serving`, `standby`, …). During every deployment CI asks
for the list of proxies as a connecting page would (`verify-site.mjs watch`); a
failed answer or an empty list fails the job, unless `deploy.mjs` reports
`stale` or `unchanged`, where doco-cd applied nothing in this run: then the
watcher states what it saw and the job does not fail (`unchanged` includes a
skip after an earlier attempt applied, which is not checked for proxies). A proxy
that is missing from the list because it
left without the server closing its tunnel, as the server states in `left` of
the same answer (`cause` `proxy` or `lost`, only `proxy` while the deployment
acts on nginx), is stated by the watcher and does not fail the job, and an empty
list counts as failed only while some proxy connected before is missing without
that statement. The nginx image digest is applied by the one-shot `nginx-upgrade`
service: it replaces the executable in the
running nginx container using nginx's live binary upgrade, while that
container keeps the port 80 listener. The first deployment installs the
supervisor by recreating nginx once; it uses the established 1 s stop window.
The daily digest updater changes the helper's image and leaves the running
nginx image pinned. The first setup permits at most 20 seconds for the one-time
container restart. After setup, the deployment watcher fails on HTTP errors
and on proxy lists that remain empty beyond the measured reconnect window
during an image upgrade (torrent-tv/meta#236).

doco-cd reports a deployment done as soon as the new slot's container runs; the
handover ends later, when the last proxy that follows moves has reached the new
instance. That took under a second in most releases and 610 s on 2026-10-06,
when the one proxy's main thread stalled for about a minute at a time and its
new connection failed twice (torrent-tv/meta#140). So after doco-cd, CI waits
for the handover itself (`verify-site.mjs handover`): it reads each slot's
`/healthz` and ends when the slot running the newest pinned version serves and
no slot is starting, taking over, handing over or draining. The watcher runs
until then. There is no deadline while a handover is under way; the 120 s
deadline applies only to the new version not appearing at all, and the job
fails at once if that slot stands by while the other serves (when both slots
run that version, the one that does not stand by is the one read). The time it took
goes into the job summary.

A configuration change reloads nginx without recreating it: doco-cd updates the
mounted files and sends SIGHUP. nginx checks the new configuration itself and
keeps serving the old one if it is invalid. doco-cd still reports such a
deployment as succeeded, so the revision check is what catches it: CI sees the old
revision and fails.

The `deploy` job is off until the `production` environment has `DEPLOY_URL`
(variable) and `DEPLOY_WEBHOOK_SECRET`, `DEPLOY_API_SECRET` (secrets).

#### Changing the servers' environment

A deployment changes at most one server slot. doco-cd recreates, in one step, every service whose
Compose configuration changed, and both slots take their `environment` from
`x-server-environment` (and the rest of their configuration from `x-server`): a commit that edits
either one changes both slots, so doco-cd stops both servers and starts both, and no server runs
until the new ones are up. That happened on 2026-12-16: the site answered 502 on the list of
proxies for 6.5 s (torrent-tv/meta#523). `depends_on` orders the starts only, and doco-cd has no
setting that orders the recreate, so the rule is kept by two checks, and an environment change
goes out as two pull requests, the slot that stands by first.

The checks (`scripts/check-slot-change.mjs`) compare the Compose hash of each slot
(`docker compose config --hash`, which is the hash doco-cd's recreate compares) at the merge base of
a move and at its head. A comment, a `depends_on` entry or a change under `nginx/` changes no
hash; an edit of `x-server`, of `x-server-environment`, or of a slot's image or `environment` does.

1. The pull request check (`bash scripts/check.sh slot-change <base> [<head>]`) refuses a change
   that changes both slots:

   ```
   ::error file=docker-compose.yml::server-a and server-b both change between <base> and <head>: doco-cd then recreates both at once and the site is left without a server (torrent-tv/meta#523). Change them in two moves, the slot that stands by first (README, "Two server slots")
   ```

2. The `deploy` job runs the same comparison for the move from `production` to the commit (a move
   can hold several commits, and `production` can be behind `main`), and when exactly one slot
   changes it asks `GET /healthz` which slot serves. It refuses when the changed slot serves:

   ```
   ::error file=docker-compose.yml::this move changes server-b, which serves now (slot b serving): doco-cd would restart it without a handover. Change the slot that stands by first (README, "Changing the servers' environment")
   ```

   It asks every 3 s and until `VERIFY_DEADLINE_MS` (120 s by default), the wait of
   `verify-site.mjs`. It refuses only on an answer that names the changed slot as serving. When no
   answer settles which slot serves by then (no answer, a status other than 200, a body that is not JSON,
   a slot in a transitional state), it lets the move through with a `::warning::` that holds the
   last answer, because a deploy is also how a site that is down is repaired.

Why the slot that stands by goes first: a server that starts next to a serving peer takes over from
it with a handover (when its version is not older than the peer's), and one that starts next to a
slot that stands by serves at once, with no handover (`decideOnPeer` in the server). Restarting the standby slot is therefore graceful, and restarting the serving slot closes
its tunnels (a proxy that does not follow moves is missing for its 5 s reconnect delay).

To change the environment in two pull requests:

1. `GET /healthz` names the slot that serves in `instance.slot` and its version in `version`; the
   other slot stands by. Pull request 1 changes the slot that stands by only: it puts the new value
   in that slot's own `environment`, below the `<<: *server-environment` merge, so the slot's own
   entry wins, and sets its `image` line to the image the serving slot runs (same tag and digest).
   The image line is needed because a restarted instance takes over from a serving peer only when its
   version is not older than the peer's, and otherwise stands by (`decideOnPeer` in the server); the
   slot that stands by normally runs the older version (a release is written into it, it takes over,
   and the previous version stays behind), so without the image line it would stand by again and no
   handover would happen. At the same version it takes over, and the roles swap.
2. When the `deploy` job of pull request 1 has ended, read `/healthz` again. Pull request 2 moves the
   value into `x-server-environment` and deletes the slot's own entry. The slot that now serves has
   the same merged environment as before, so it is not recreated; only the other slot, which now
   stands by, is recreated. Both slots run the same version, so it takes over, and the roles swap
   again.

When a check refuses a change that is already on `main` (the deploy check refuses after the merge,
for example because a release swapped the roles in between), `production` stays where it is and
every later run compares it with a head that still holds the change, so each refuses too. The way
out is a pull request that reverts the environment change; the move to its head then changes
nothing and passes. After it, make the change again as the two pull requests above, starting with
the slot that stands by.

### First time on a host (torrent-tv/meta#93, stage 8.5)

1. Snapshot what runs: `git -C /websites/infra rev-parse HEAD`, and an override
   with the digest of every running image, e.g.
   `/websites/rollback/<date>/images.yml` with `image: <repository>@<digest>`.
2. Create `production` on a commit of `main` whose checks passed.
3. Put the doco-cd secrets on the host (`/websites/doco-cd/secrets/webhook_secret`,
   `api_secret`, mode 400) and start it:
   `docker compose -p doco-cd -f /websites/infra/host/doco-cd/docker-compose.yml up -d`.
   On start it applies `production` at once (and removes watchtower, an orphan of
   the `infra` project now). A second run, if needed, goes through loopback:
   `curl -fsS -X POST -H "x-api-key: …" "http://127.0.0.1:8090/v1/api/poll/run?wait=true"`.
   Install the log files' rule and rotation first (see [Logs](#logs)), so the
   first lines of every container already land in their files.
4. Run the main workflow by hand to check the site, then set `DEPLOY_URL` and the
   two secrets in the `production` environment.

Rollback of that first switch:

```bash
docker compose -p doco-cd down
cd /websites/infra && git checkout <snapshot revision>
docker compose -p infra -f docker-compose.yml -f docker-compose.prod.yml -f /websites/rollback/<date>/images.yml up -d --remove-orphans --pull never
```

### Disk space

A full disk once stopped every release from rolling out, and nothing said so: on
2026-09-05 Docker held 285 images (20.68 GB) on the 24 GB droplet, and watchtower
could no longer pull (torrent-tv/meta#71). Three things keep that from recurring:

1. **Old images are removed at each deployment.** `prune_images: true` in
   `.doco-cd.yaml` makes doco-cd remove the previous image of every service whose
   image changed. Checked 2026-10-05: 24 server releases through doco-cd left no
   image behind. The 61 nameless images still on disk were all pulled by
   watchtower before 2026-10-03; removing them with `docker image prune -f` freed
   4.76 GB (`df`: 9.59 GB used before, 4.83 GB after).
2. **A rollout that did not happen fails CI.** After every deployment
   `scripts/verify-site.mjs` checks that `/env.js` reports the pinned server
   version, and the server's own release waits for the same.
3. **Free space is measured.** The server's `GET /health` states `disk:
   { freeBytes, reserveBytes }` for the filesystem holding its cache, which on the
   droplet is the one holding Docker's images too. `verify-site.mjs disk` fails
   when the free space is below the cache reserve plus the size of the pinned
   server image as GHCR stores it (config and compressed layers). That size is a
   lower bound of what the next pull needs: Docker also keeps the unpacked layers.
   It runs after every deployment and daily in the Dependencies workflow, and
   writes the figures into the job summary.

### By hand, when doco-cd is not available

```bash
cd /websites/infra && git checkout production && git pull && ./prod.sh
```

## Logs

Every container of this host — `server`, `nginx` and `doco-cd` — logs through
Docker's `journald` driver with a tag naming its source. The lines therefore live
in the host journal, not in the container, and outlive the container that every
deployment recreates. Before torrent-tv/meta#96 they used the `json-file` driver
and were deleted with the container on each deployment.

journald forwards each line to rsyslog, and the rule in
[`host/logs/30-torrent-tv.conf`](host/logs/30-torrent-tv.conf) writes it to a
plain-text file named by its source:

| File | Source | Journal tag |
|------|--------|-------------|
| `/var/log/torrent-tv/server.log` | the server's own output | `torrent-tv-server` |
| `/var/log/torrent-tv/client.log` | browser lines forwarded to `POST /api/client-logs` | `torrent-tv-server`, line begins with `[client ` |
| `/var/log/torrent-tv/nginx.log` | nginx access and error log | `torrent-tv-nginx` |
| `/var/log/torrent-tv/doco-cd.log` | doco-cd's deployments | `torrent-tv-doco-cd` |

Each line begins with the host's time (RFC 3339, microseconds, UTC) and the tag.
A browser line also carries the browser's own time and the session ids: `[client
<device> <sessionId> sig=<signalSessionId>] <HH:MM:SS.mmm> <level>: …`. The `sig`
id is the one the proxy prints as `[webrtc] Session <id>`. The browser writes to
the droplet only until it has a data channel and when the page unloads; the rest
of a viewing is on the proxy (`proxy/docs/logs.md`).

Reading:

```bash
ssh do 'tail -n 500 /var/log/torrent-tv/client.log'
ssh do 'grep sig=<signalSessionId> /var/log/torrent-tv/client.log'
ssh do 'zgrep -h <text> /var/log/torrent-tv/server.log*'   # rotated turns too; not in time order
ssh do 'journalctl -t torrent-tv-server --since "2026-10-05 09:00" --until "2026-10-05 10:00" -o short-iso-precise'
```

`docker logs infra-server-a-1` (or `-b-1`) shows only the lines of the CURRENT container: with
the `journald` driver Docker reads the journal by container id, and a deployment
gives the server a new one. Use the files or `journalctl -t` for anything older.

Do not leave `docker logs` running on the host. On 2026-10-05 three `docker logs
--tail N infra-server-1` started on 2026-09-11 were still running: they read the
deleted `json-file` log of a container replaced long before, and dockerd spun on
that read at 95-100 % of the droplet's single CPU for 24 days, leaving the server
the rest. Stopping them took dockerd to 1 tick in 1000 and `docker image ls` from
29 s to 0.5 s. Read the files above; if `docker logs` is needed, bound it with
`timeout`.

Retention: the files rotate daily, and earlier once a file passes 100 MB when
logrotate next runs; fourteen turns are kept, compressed
([`host/logs/torrent-tv.logrotate`](host/logs/torrent-tv.logrotate)). The journal
is bounded by journald's own limit, 10 % of the file system. Both figures are a
choice of how much to keep, not a measurement.

Control at start: `TTV_LOG_DRIVER` picks the Docker logging driver for every
service (default `journald`; `docker-compose.local.yml` defaults it to
`json-file`, since Docker Desktop has no journald). The tag is fixed per service,
because the file it lands in is chosen by it.

Installing the rule and the rotation on a host (by hand: CI has no login to the
host):

```bash
install -m 644 /websites/infra/host/logs/30-torrent-tv.conf /etc/rsyslog.d/30-torrent-tv.conf
install -m 644 /websites/infra/host/logs/torrent-tv.logrotate /etc/logrotate.d/torrent-tv
install -d -o syslog -g adm -m 0755 /var/log/torrent-tv
rsyslogd -N1 && systemctl restart rsyslog
```

`rsyslogd -N1` checks the whole configuration first: an invalid rule leaves
rsyslog writing nothing at all until it is fixed.

## Local Development

Build the server image from source instead of pulling from GHCR:

```bash
cd infra
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build
```

nginx is available at `http://localhost:80`. The `docker-compose.local.yml` overlay overrides the server's `image:` with a `build: context: ../server` so docker compose builds from your local changes.

## nginx Configuration

### Static files via Docker volume

Each server container copies the page into `releases/<version>-<slot>-<start time>` of the `torrent-tv-server-static` volume when it starts, and the slot that starts to serve points the link `current` at its own copy in one step, keeping the previous copy for pages loaded just before. nginx mounts the volume read-only and serves `current` directly — the Node.js process is never hit for static assets.

```
Browser → nginx → Docker volume → response   (fast, no Node.js hop)
Browser → nginx → Node.js       → response   (fallback for /api, /health, /ws)
```

### WebSocket proxying

The `/ws/` location block sets the correct upgrade headers (`Upgrade`, `Connection`) and uses a 3600 s `proxy_read_timeout` so long-lived WebSocket connections — the proxy tunnel and browser signalling — don't get killed by nginx's idle timeout.

```nginx
location /ws/ {
    proxy_pass http://torrent_tv_server;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

### Dynamic upstream resolution

The upstream names both slots and resolves them through Docker's internal DNS while nginx runs, so a slot that a deployment recreates is picked up without a reload. A 503 from a slot that does not serve sends the request to the other; no slot is ever marked down.

```nginx
upstream torrent_tv_server {
    zone torrent_tv_server 64k;
    resolver 127.0.0.11 valid=10s;
    server server-a:8080 resolve max_fails=0;
    server server-b:8080 resolve max_fails=0;
}
proxy_next_upstream error timeout http_502 http_503 non_idempotent;
```

### Adding a new service

1. Add the service to `docker-compose.yml`.
2. Create `nginx/<your-domain>.conf` — copy `webauth.courses.conf` as a template and change `server_name`, `root` and the upstream.
3. Add a DNS A record in Cloudflare pointing to the droplet IP with the orange cloud enabled (proxy mode).
4. Raise the number in `nginx/revision.common` in the same commit; CI refuses the commit otherwise, and the deployment reloads nginx.

## CI / CD

| Step | Where | Trigger |
|------|-------|---------|
| Build and push the server image | GitHub Actions (`server` repo) | a release on `main` |
| Write the server version and digest here | the `install` job of the server release, with the `torrent-tv-release` app | the same release |
| Version, check, release, move `production`, apply, verify | GitHub Actions (this repo) + doco-cd | push to `main` |
| Update dependencies, alerts and pinned digests | GitHub Actions (this repo, daily) | schedule |

## Volumes

| Volume | Used by | Purpose |
|--------|---------|---------|
| `infra_torrent-tv-server-static` | `server` (rw), `nginx` (ro) | Frontend static files; avoids serving them through Node.js |

## Environment Variables

| Variable | Default | Set in |
|----------|---------|--------|
| `PORT` | `8080` | `docker-compose.yml` |
| `NODE_ENV` | `production` | Server `Dockerfile` |
| `TMDB_READ_TOKEN`, `OPENSUBTITLES_API_KEY`, `JIMAKU_API_KEY`, `STASHDB_API_KEY`, `THEPORNDB_API_KEY` | unset (the provider is off) | GitHub secrets, delivered by the pipeline; see [Secrets](#secrets) |
| `SERVER_PUBLIC_HOST` | `webauth.courses` (`localhost` with `docker-compose.local.yml`, overridable by `TTV_PUBLIC_HOST`) | `docker-compose.yml`; the host a proxy signs in its identity proof |
| `TTV_LOG_DRIVER` | `journald` (`json-file` with `docker-compose.local.yml`) | the shell or `.env` at `docker compose up`; see [Logs](#logs) |

## Server cache and subtitle providers

The `torrent-tv-server-cache` volume holds the server's independent cache of
catalogue records, subtitle search results and selected subtitle files. It is
not shared with proxy torrent storage. `SERVER_CACHE_MIB` limits the database
to 1024 MiB initially; entries are evicted by last access across all namespaces.
The server reserves 256 MiB of free disk space before a cache write. The volume
survives image replacement and is owned by the image's `app` user.

Provider credentials are environment variables of the server, delivered like
every other secret (see [Secrets](#secrets)). A missing one disables its
provider without preventing server startup.

## Secrets

Secrets are stored only as GitHub secrets of the `production` environment of
this repository: `TMDB_READ_TOKEN`, `OPENSUBTITLES_API_KEY`, `JIMAKU_API_KEY`,
`STASHDB_API_KEY`, `THEPORNDB_API_KEY`. Nothing is placed on the droplet by hand
and no secret is in git, in an image or in a file the server reads.

How a value gets from GitHub to the server's environment:

1. The deploy job (`Deliver the secrets`) sends the names and values over SSH to
   the droplet. The key (`DEPLOY_SSH_KEY`) is restricted in `authorized_keys` to one
   command, `/usr/local/sbin/ttv-apply-secrets` (`host/secrets/apply-secrets.sh`), so
   it can do nothing else on the host. The host is pinned by `DEPLOY_SSH_KNOWN_HOSTS`
   and addressed by `DEPLOY_SSH_HOST`, both variables of the environment.
2. The command accepts only the five names above and values of a restricted
   alphabet, writes `/websites/infra/secrets.env` (mode 600) and, when it changed,
   recreates doco-cd.
3. doco-cd reads the file as its own environment (`env_file`) and hands it to the
   compose interpolation (`PASS_ENV`), so `${STASHDB_API_KEY:-}` in
   `docker-compose.yml` has the value. The deployment that follows starts the
   services with it.

To add or rotate a secret: set the GitHub secret (`gh secret set NAME --repo
torrent-tv/infra --env production`), add a new name to `apply-secrets.sh`, the
workflow step and `docker-compose.yml` if it is new, and let the next deployment
run. doco-cd does not redeploy a commit it has already applied, so a rotation
that changes only a value takes effect with the next commit that is deployed.

## Troubleshooting

**A deployment failed in CI**
The `deploy` job prints doco-cd's verdict and every check that did not pass.
doco-cd's own log: `/var/log/torrent-tv/doco-cd.log` (see [Logs](#logs)).

**WebSocket connections drop after 100 s behind Cloudflare**
Cloudflare's free plan has a 100 s WebSocket idle timeout. The proxy tunnel and browser signalling WebSocket reconnect by themselves.
