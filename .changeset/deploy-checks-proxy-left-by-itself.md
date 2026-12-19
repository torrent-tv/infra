---
"torrent-tv-infra": patch
---

The deploy checks no longer fail when a proxy is missing because it left without the server closing its tunnel, as the server states in the proxy list. In a deployment that changes nginx only a proxy that sent its own close counts. A proxy that is missing without that statement still fails them.
