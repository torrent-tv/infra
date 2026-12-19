---
"torrent-tv-infra": patch
---

The deploy checks no longer fail when a proxy is missing because it left by its own stop, as the server states in the proxy list. A proxy that is missing without that statement still fails them.
