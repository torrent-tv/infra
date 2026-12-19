---
"torrent-tv-infra": patch
---

A deployment that changes nothing no longer fails because the only proxy left the pool on its own while the deployment ran. When the deployment applies nothing, the checks say what they saw and the job passes.
