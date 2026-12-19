---
"torrent-tv-infra": patch
---

A deployment that changes both server slots, or the slot that serves, is refused before it touches the droplet (`scripts/check-slot-change.mjs`, `check.sh slot-change`); the environment is changed in two pull requests, the slot that stands by first (README, "Changing the servers' environment").
