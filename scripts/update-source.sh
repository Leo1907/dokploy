#!/usr/bin/env bash
# Update an existing production install: pull source, rebuild the image,
# roll the swarm service. Migrations run automatically when the new container
# boots (image CMD); postgres data volume is untouched.
#
# If scripts/review-gate.env exists (copy review-gate.env.example), the review
# agent service is built and kept in sync too and the panel gets the
# AGENT_REVIEW_* env. Without it the panel runs exactly like stock Dokploy.
#
# Usage:
#   sudo bash scripts/update-source.sh [--dir /opt/leo-dokploy] [--branch agent-review-gate]
set -euo pipefail

INSTALL_DIR="/opt/leo-dokploy"
BRANCH=""
IMAGE="leo-dokploy:latest"
SERVICE="dokploy"
AGENT_SERVICE="dokploy-review-agent"
AGENT_IMAGE="leo-review-agent:latest"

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
fail() { printf '\n\033[1;31m!! %s\n' "$*" >&2; exit 1; }

# Optional review-gate configuration; never committed (see .gitignore).
REVIEW_ENV_FILE="$INSTALL_DIR/scripts/review-gate.env"
if [[ -f "$REVIEW_ENV_FILE" ]]; then
	log "loading review-gate env ($REVIEW_ENV_FILE)"
	set -a
	# shellcheck disable=SC1090
	source "$REVIEW_ENV_FILE"
	set +a
fi

log "git pull"
cd "$INSTALL_DIR"
BRANCH=${BRANCH:-$(git rev-parse --abbrev-ref HEAD)}
git fetch origin "$BRANCH"
git reset --hard "origin/$BRANCH"

log "rebuilding image"
docker build -t "$IMAGE" "$INSTALL_DIR"

if [[ -n "${AZURE_OPENAI_API_KEY:-}" && -n "${AGENT_TOKEN:-}" ]]; then
	log "building review agent image"
	docker build -t "$AGENT_IMAGE" "$INSTALL_DIR/apps/review-agent"

	log "syncing the review agent service"
	AGENT_ENV_ARGS=(-e "AGENT_TOKEN=${AGENT_TOKEN}")
	AGENT_ENV_ARGS+=(-e "AGENT_ALLOWED_ROOT=${AGENT_ALLOWED_ROOT:-/etc/dokploy/applications}")
	AGENT_ENV_ARGS+=(-e "AZURE_OPENAI_ENDPOINT=${AZURE_OPENAI_ENDPOINT:?set AZURE_OPENAI_ENDPOINT in review-gate.env}")
	AGENT_ENV_ARGS+=(-e "AZURE_OPENAI_API_KEY=${AZURE_OPENAI_API_KEY}")
	AGENT_ENV_ARGS+=(-e "AZURE_OPENAI_DEPLOYMENT=${AZURE_OPENAI_DEPLOYMENT:-gpt-4.1-mini}")
	[[ -n "${AGENT_TIMEOUT_MS:-}" ]] && AGENT_ENV_ARGS+=(-e "AGENT_TIMEOUT_MS=${AGENT_TIMEOUT_MS}")
	[[ -n "${AGENT_MAX_CONCURRENCY:-}" ]] && AGENT_ENV_ARGS+=(-e "AGENT_MAX_CONCURRENCY=${AGENT_MAX_CONCURRENCY}")
	[[ -n "${AGENT_MAX_TOTAL_CHARS:-}" ]] && AGENT_ENV_ARGS+=(-e "AGENT_MAX_TOTAL_CHARS=${AGENT_MAX_TOTAL_CHARS}")

	if docker service inspect "$AGENT_SERVICE" >/dev/null 2>&1; then
		docker service update --detach --image "$AGENT_IMAGE" "${AGENT_ENV_ARGS[@]}" "$AGENT_SERVICE"
	else
		docker service create \
			--name "$AGENT_SERVICE" \
			--replicas 1 \
			--network dokploy-network \
			--constraint 'node.role == manager' \
			--mount type=bind,source=/etc/dokploy/applications,target=/etc/dokploy/applications,readonly \
			"${AGENT_ENV_ARGS[@]}" \
			"$AGENT_IMAGE" >/dev/null
	fi
fi

log "rolling the service (migrations run on container boot)"
if [[ -n "${AZURE_OPENAI_API_KEY:-}" && -n "${AGENT_TOKEN:-}" ]]; then
	docker service update \
		--image "$IMAGE" \
		--env-add "AGENT_REVIEW_URL=${AGENT_REVIEW_URL:-http://${AGENT_SERVICE}:8080}" \
		--env-add "AGENT_REVIEW_TOKEN=${AGENT_REVIEW_TOKEN:-${AGENT_TOKEN}}" \
		--env-add "AGENT_REVIEW_TIMEOUT_MS=${AGENT_REVIEW_TIMEOUT_MS:-120000}" \
		--env-add "AGENT_REVIEW_FAIL_MODE=${AGENT_REVIEW_FAIL_MODE:-open}" \
		"$SERVICE"
else
	docker service update --image "$IMAGE" "$SERVICE"
fi

log "waiting for the dashboard"
i=0
until curl -fsS -o /dev/null http://localhost:3000 2>/dev/null || [ "$i" -ge 60 ]; do
	i=$((i + 1))
	sleep 5
done
[ "$i" -lt 60 ] || fail "dashboard did not come back — logs: docker service logs $SERVICE -f"

if [[ -n "${AZURE_OPENAI_API_KEY:-}" && -n "${AGENT_TOKEN:-}" ]]; then
	log "review agent health"
	j=0
	until docker run --rm --network dokploy-network curlimages/curl -fsS -o /dev/null "http://${AGENT_SERVICE}:8080/healthz" 2>/dev/null || [ "$j" -ge 20 ]; do
		j=$((j + 1))
		sleep 3
	done
	[ "$j" -lt 20 ] || fail "review agent did not become healthy — logs: docker service logs $AGENT_SERVICE -f"
	echo "Review gate: ON (agent image $AGENT_IMAGE)"
else
	echo "Review gate: OFF (no scripts/review-gate.env) — panel runs without agent review"
fi

log "done"
echo "Running: $(git -C "$INSTALL_DIR" log --oneline -1)"
echo "Database data was not touched; migrations are additive."
