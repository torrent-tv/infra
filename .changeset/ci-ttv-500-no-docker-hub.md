---
"torrent-tv-infra": patch
---

CI no longer pulls from Docker Hub: commitlint runs from npm, the actionlint step is removed and the nginx checks pull the pinned digest from mirror.gcr.io.
