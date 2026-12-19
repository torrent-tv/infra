---
"torrent-tv-infra": patch
---

A missing proxy no longer fails the deployment: the deploy checks state an empty proxy list and each missing proxy and pass. A failed answer of the proxy list still fails.
