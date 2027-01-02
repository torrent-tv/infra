#!/usr/bin/env bash
# The checks of the compose files and nginx that need no secret and no network
# beyond pulling the pinned images. main.yml runs them one step each, so a run shows
# which one failed; dependencies.yml runs `all` on every commit it prepares.
#
#   bash scripts/check.sh tools | images | compose | nginx | nginx-upgrade | nginx-start
#   bash scripts/check.sh revision <base-commit> [<head-commit>]
#   bash scripts/check.sh slot-change <base-commit> [<head-commit>]
#   bash scripts/check.sh all
set -euo pipefail
cd "$(dirname "$0")/.."

tools() {
  # Security rule 6: Node (.node-version) and npm (packageManager) are exact versions,
  # and the runner provides exactly those. npm is the one bundled with that Node.
  local node_want npm_want
  node_want="v$(tr -d '[:space:]' < .node-version)"
  npm_want=$(node -p 'require("./package.json").packageManager.replace(/^npm@/, "")')
  if [ "$(node --version)" != "$node_want" ] || [ "$(npm --version)" != "$npm_want" ]; then
    echo "::error::node $(node --version) and npm $(npm --version) run here; the repository pins node $node_want and npm $npm_want"
    return 1
  fi
  echo "node $node_want and npm $npm_want"
}

images() {
  # So the file says exactly what runs.
  if grep -hE '^\s+image:' docker-compose.yml host/doco-cd/docker-compose.yml | grep -v '@sha256:'; then
    echo "::error::an image above is not pinned by digest"
    return 1
  fi
}

compose() {
  docker compose -f docker-compose.yml config --quiet
  docker compose -f host/doco-cd/docker-compose.yml config --quiet
}

docker_hub_mirror() {
  # CI pulls the image the compose file pins, by the same digest, from Google's Docker Hub mirror:
  # Docker Hub answers 429 to the shared CI addresses (run 49904994997). The droplet still pulls the
  # compose file's reference. `nginx:alpine@sha256:<d>` becomes `mirror.gcr.io/library/nginx@sha256:<d>`.
  printf 'mirror.gcr.io/library/%s@%s\n' "$(printf '%s' "$1" | sed -E 's/:[^:@]*@.*$//')" "${1#*@}"
}

nginx() {
  # Checked by the nginx image that will run it.
  local image
  image=$(sed -nE '/^  nginx:/,/^  [^ ]/s/^    image: (.*)$/\1/p' docker-compose.yml)
  image=$(docker_hub_mirror "$image")
  docker run --rm -v "$PWD/nginx:/etc/nginx/conf.d:ro" "$image" nginx -t
}

nginx_upgrade() {
  local image
  image=$(sed -nE '/^  nginx-upgrade:/,/^  [^ ]/s/^    image: (.*)$/\1/p' docker-compose.yml)
  NGINX_UPGRADE_IMAGE=$(docker_hub_mirror "$image") bash scripts/check-nginx-live-upgrade.sh
}

nginx_start() {
  # The supervisor with the nginx image that will run it.
  local image
  image=$(sed -nE '/^  nginx:/,/^  [^ ]/s/^    image: (.*)$/\1/p' docker-compose.yml)
  NGINX_IMAGE=$(docker_hub_mirror "$image") node --test test/nginx-supervisor-image.test.js
}

revision() {
  # CI reads the revision back after deploying.
  local base=${1:-} head=${2:-HEAD}
  if [ -n "$base" ] && ! [[ "$base" =~ ^0+$ ]] && git cat-file -e "$base^{commit}" 2>/dev/null; then
    node scripts/check-nginx-revision.mjs "$base..$(git rev-parse "$head")"
  fi
}

slot_change() {
  # doco-cd recreates both server slots at once when one move changes both.
  local base=${1:-} head=${2:-HEAD}
  if [ -n "$base" ] && ! [[ "$base" =~ ^0+$ ]] && git cat-file -e "$base^{commit}" 2>/dev/null; then
    node scripts/check-slot-change.mjs "$base..$(git rev-parse "$head")"
  else
    echo "skip: no base commit to compare the server slots with"
  fi
}

case "${1:-}" in
  tools) tools ;;
  images) images ;;
  compose) compose ;;
  nginx) nginx ;;
  nginx-upgrade) nginx_upgrade ;;
  nginx-start) nginx_start ;;
  revision) revision "${2:-}" "${3:-HEAD}" ;;
  slot-change) slot_change "${2:-}" "${3:-HEAD}" ;;
  all) tools && images && compose && nginx && nginx_upgrade && nginx_start ;;
  *) echo "usage: bash scripts/check.sh tools|images|compose|nginx|nginx-upgrade|nginx-start|revision <base> [<head>]|slot-change <base> [<head>]|all" >&2; exit 2 ;;
esac
