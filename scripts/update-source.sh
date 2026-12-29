#!/usr/bin/env bash
# Update an existing production install: pull source, rebuild the image,
# roll the swarm service. Migrations run automatically when the new container
# boots (image CMD); postgres data volume is untouched.
#
# Usage:
#   sudo bash scripts/update-source.sh [--dir /opt/leo-dokploy] [--branch agent-review-gate]
set -euo pipefail

INSTALL_DIR="/opt/leo-dokploy"
BRANCH=""
IMAGE="leo-dokploy:latest"
SERVICE="dokploy"

while [[ $# -gt 0 ]]; do
	case "$1" in
		--dir) INSTALL_DIR="$2"; shift 2 ;;
		--branch) BRANCH="$2"; shift 2 ;;
		*) echo "unknown arg: $1" >&2; exit 1 ;;
	esac
done

[[ "$(id -u)" -eq 0 ]] || { echo "run as root (sudo)"; exit 1; }
[[ -d "$INSTALL_DIR/.git" ]] || { printf 'not an install dir: %s\n' "$INSTALL_DIR" >&2; exit 1; }

log() { printf '\n\033[1;34m== %s ==\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31m!! %s\033[0m\n' "$*" >&2; exit 1; }

log "git pull"
cd "$INSTALL_DIR"
BRANCH=${BRANCH:-$(git rev-parse --abbrev-ref HEAD)}
git fetch origin "$BRANCH"
git reset --hard "origin/$BRANCH"

log "rebuilding image"
docker build -t "$IMAGE" "$INSTALL_DIR"

log "rolling the service (migrations run on container boot)"
docker service update --image "$IMAGE" "$SERVICE"

log "waiting for the dashboard"
i=0
until curl -fsS -o /dev/null http://localhost:3000 2>/dev/null || [ "$i" -ge 60 ]; do
	i=$((i + 1))
	sleep 5
done
[ "$i" -lt 60 ] || fail "dashboard did not come back — logs: docker service logs $SERVICE -f"

log "done"
echo "Running: $(git -C "$INSTALL_DIR" log --oneline -1)"
echo "Database data was not touched; migrations are additive."
