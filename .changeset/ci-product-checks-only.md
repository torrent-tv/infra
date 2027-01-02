---
"torrent-tv-infra": patch
---

CI now checks the product only: images, compose files, nginx, server slots and the tests of the scripts. Branch and commit names are checked by GitHub rulesets, and the checks of the agents' process run in the agents' hook. The git hooks and the commitlint configuration are gone; the dependency job checks the messages of the commits it prepares with `scripts/commit-msg.sh`.
