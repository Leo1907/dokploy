#!/usr/bin/env bash
# Update an existing source-built Leo Dokploy install: pull code, install deps,
# run additive migrations, restart the service. Database volumes are untouched.
#
# Usage:
#   sudo bash scripts/update-source.sh [--dir /opt/leo-dokploy] [--branch agent-review-gate]
set -euo pipefail

INSTALL_DIR="/opt/leo-dokploy"
BRANCH=""

while [[ $# -gt 0 ]]; do
	case "$1" in
		--dir) INSTALL_DIR="$2"; shift 2 ;;
		--branch) BRANCH="$2"; shift 2 ;;
		*) echo "unknown arg: $1" >&2; exit 1 ;;
	esac
done

[[ "$(id -u)" -eq 0 ]] || { echo "run as root (sudo)"; exit 1; }
[[ -d "$INSTALL_DIR/.git" ]] || { printf 'not an install dir: %s\n' "$INSTALL_DIR" >&2; exit 1; }
[[ -f /etc/leo-dokploy-mode ]] || echo development > /etc/leo-dokploy-mode
MODE=$(cat /etc/leo-dokploy-mode)

log() { printf '\n\033[1;34m== %s ==\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31m!! %s\033[0m\n' "$*" >&2; exit 1; }

log "git pull"
cd "$INSTALL_DIR"
BRANCH=${BRANCH:-$(git rev-parse --abbrev-ref HEAD)}
git fetch origin "$BRANCH"
git reset --hard "origin/$BRANCH"

log "pnpm install"
export npm_config_registry="${npm_config_registry:-https://registry.npmjs.org/}"
pnpm install

log "migrations (additive — existing data is preserved)"
(
	cd "$INSTALL_DIR"
	export NODE_ENV="$MODE"
	pnpm --filter=dokploy exec tsx -r dotenv/config setup.ts
	cd apps/dokploy
	pnpm run migration:run
)

log "restart service"
systemctl restart leo-dokploy
sleep 8
systemctl is-active leo-dokploy >/dev/null || fail "service failed to restart — check: journalctl -u leo-dokploy -n 50"

for i in $(seq 1 12); do
	if curl -fsS -o /dev/null http://localhost:3000; then
		log "done"
		echo "Dashboard healthy at http://localhost:3000 (version: $(git -C "$INSTALL_DIR" log --oneline -1))"
		exit 0
	fi
	sleep 5
done
fail "service is running but :3000 did not respond — check logs: journalctl -u leo-dokploy -n 50"
