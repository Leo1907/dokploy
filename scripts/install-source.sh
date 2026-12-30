#!/usr/bin/env bash
# Production installer for the Leo fork of Dokploy, built from source.
# Mirrors the official dokploy install.sh architecture: the app runs as a
# Docker Swarm service built from this repository's Dockerfile, postgres runs
# as a swarm service with a docker secret password, traefik is created by the
# app itself on first boot (ports 80/443).
#
# Usage (on the target Linux box):
#   sudo bash scripts/install-source.sh \
#     [--branch agent-review-gate] [--repo https://github.com/Leo1907/dokploy.git] \
#     [--dir /opt/leo-dokploy] [--ca-file /path/to/corp-ca.pem] [--tag leo-dokploy]
#
# Requires ports 80, 443 and 3000 to be free.
set -euo pipefail

BRANCH="agent-review-gate"
REPO_URL="https://github.com/Leo1907/dokploy.git"
INSTALL_DIR="/opt/leo-dokploy"
CA_FILE=""
IMAGE="leo-dokploy:latest"
SERVICE="dokploy"

while [[ $# -gt 0 ]]; do
	case "$1" in
		--branch) BRANCH="$2"; shift 2 ;;
		--repo) REPO_URL="$2"; shift 2 ;;
		--dir) INSTALL_DIR="$2"; shift 2 ;;
		--ca-file) CA_FILE="$2"; shift 2 ;;
		*) echo "unknown arg: $1" >&2; exit 1 ;;
	esac
done

[[ "$(id -u)" -eq 0 ]] || { echo "run as root (sudo)"; exit 1; }
log() { printf '\n\033[1;34m== %s ==\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31m!! %s\033[0m\n' "$*" >&2; exit 1; }
port_in_use() { ss -tlnH 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1$"; }

for p in 80 443 3000; do
	if port_in_use "$p"; then
		fail "port $p is in use — Dokploy needs ports 80, 443 and 3000 free"
	fi
done

log "base packages"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates git openssl

if [[ -n "$CA_FILE" ]]; then
	log "installing corporate CA"
	cp "$CA_FILE" /usr/local/share/ca-certificates/leo-corp-ca.crt
	update-ca-certificates
fi

log "docker engine"
if ! command -v docker >/dev/null 2>&1; then
	install -m 0755 -d /etc/apt/keyrings
	curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
	chmod a+r /etc/apt/keyrings/docker.asc
	echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
		> /etc/apt/sources.list.d/docker.list
	apt-get update -y
	DEBIAN_FRONTEND=noninteractive apt-get install -y \
		docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker

log "docker swarm"
if [[ "$(docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null)" != "active" ]]; then
	ADVERTISE_ADDR=${ADVERTISE_ADDR:-$(hostname -I | awk '{print $1}')}
	docker swarm init --advertise-addr "$ADVERTISE_ADDR" 2>/dev/null || docker swarm init
fi

log "overlay network"
docker network rm dokploy-network >/dev/null 2>&1 || true
docker network create --driver overlay --attachable dokploy-network

log "source code"
if [[ -d "$INSTALL_DIR/.git" ]]; then
	git -C "$INSTALL_DIR" fetch origin "$BRANCH"
	git -C "$INSTALL_DIR" checkout "$BRANCH"
	git -C "$INSTALL_DIR" reset --hard "origin/$BRANCH"
else
	git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

# Optional review-gate configuration; never committed (see .gitignore).
REVIEW_ENV_FILE="$INSTALL_DIR/scripts/review-gate.env"
if [[ -f "$REVIEW_ENV_FILE" ]]; then
	log "loading review-gate env ($REVIEW_ENV_FILE)"
	set -a
	# shellcheck disable=SC1090
	source "$REVIEW_ENV_FILE"
	set +a
fi

log "building image from source (first run takes 10-20 minutes)"
docker build -t "$IMAGE" "$INSTALL_DIR"

REVIEW_GATE_ON=0
if [[ -n "${AZURE_OPENAI_API_KEY:-}" && -n "${AGENT_TOKEN:-}" ]]; then
	REVIEW_GATE_ON=1
	log "building review agent image"
	docker build -t leo-review-agent:latest "$INSTALL_DIR/apps/review-agent"

	log "review agent service"
	docker service rm dokploy-review-agent >/dev/null 2>&1 || true
	AGENT_ENV_ARGS=(-e "AGENT_TOKEN=${AGENT_TOKEN}")
	AGENT_ENV_ARGS+=(-e "AGENT_ALLOWED_ROOT=${AGENT_ALLOWED_ROOT:-/etc/dokploy/applications}")
	AGENT_ENV_ARGS+=(-e "AZURE_OPENAI_ENDPOINT=${AZURE_OPENAI_ENDPOINT:?set AZURE_OPENAI_ENDPOINT in review-gate.env}")
	AGENT_ENV_ARGS+=(-e "AZURE_OPENAI_API_KEY=${AZURE_OPENAI_API_KEY}")
	AGENT_ENV_ARGS+=(-e "AZURE_OPENAI_DEPLOYMENT=${AZURE_OPENAI_DEPLOYMENT:-gpt-4.1-mini}")
	[[ -n "${AGENT_TIMEOUT_MS:-}" ]] && AGENT_ENV_ARGS+=(-e "AGENT_TIMEOUT_MS=${AGENT_TIMEOUT_MS}")
	docker service create \
		--name dokploy-review-agent \
		--replicas 1 \
		--network dokploy-network \
		--constraint 'node.role == manager' \
		--mount type=bind,source=/etc/dokploy/applications,target=/etc/dokploy/applications,readonly \
		"${AGENT_ENV_ARGS[@]}" \
		leo-review-agent:latest >/dev/null
fi

log "secrets + state dirs"
mkdir -p /etc/dokploy
chmod 755 /etc/dokploy
POSTGRES_PASSWORD=$(openssl rand -hex 16)
AUTH_SECRET=$(openssl rand -hex 32)
docker secret rm dokploy_postgres_password >/dev/null 2>&1 || true
docker secret rm dokploy_auth_secret >/dev/null 2>&1 || true
echo "$POSTGRES_PASSWORD" | docker secret create dokploy_postgres_password - >/dev/null
echo "$AUTH_SECRET" | docker secret create dokploy_auth_secret - >/dev/null

log "postgres service"
if ! docker service inspect dokploy-postgres >/dev/null 2>&1; then
	docker service create \
		--name dokploy-postgres \
		--constraint 'node.role==manager' \
		--network dokploy-network \
		--env POSTGRES_USER=dokploy \
		--env POSTGRES_DB=dokploy \
		--secret source=dokploy_postgres_password,target=/run/secrets/postgres_password \
		--env POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password \
		--mount type=volume,source=dokploy-postgres,target=/var/lib/postgresql/data \
		postgres:16
	i=0
	until docker exec "$(docker ps -q -f name=dokploy-postgres)" pg_isready -q -U dokploy >/dev/null 2>&1 || [ "$i" -ge 30 ]; do
		i=$((i + 1))
		sleep 2
	done
fi

log "dokploy service (app self-provisions traefik + remaining setup on first boot)"
PANEL_ENV_ARGS=()
if [[ "$REVIEW_GATE_ON" -eq 1 ]]; then
	PANEL_ENV_ARGS+=(
		--env-add "AGENT_REVIEW_URL=${AGENT_REVIEW_URL:-http://dokploy-review-agent:8080}"
		--env-add "AGENT_REVIEW_TOKEN=${AGENT_REVIEW_TOKEN:-${AGENT_TOKEN}}"
		--env-add "AGENT_REVIEW_TIMEOUT_MS=${AGENT_REVIEW_TIMEOUT_MS:-300000}"
		--env-add "AGENT_REVIEW_FAIL_MODE=${AGENT_REVIEW_FAIL_MODE:-open}"
	)
fi
docker service rm "$SERVICE" >/dev/null 2>&1 || true
docker service create \
	--name "$SERVICE" \
	--replicas 1 \
	--network dokploy-network \
	--mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
	--mount type=bind,source=/etc/dokploy,target=/etc/dokploy \
	--mount type=volume,source=dokploy,target=/root/.docker \
	--secret source=dokploy_postgres_password,target=/run/secrets/postgres_password \
	--secret source=dokploy_auth_secret,target=/run/secrets/dokploy_auth_secret \
	--env POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password \
	--env BETTER_AUTH_SECRET_FILE=/run/secrets/dokploy_auth_secret \
	"${PANEL_ENV_ARGS[@]}" \
	--publish published=3000,target=3000,mode=host \
	--update-parallelism 1 \
	--update-order stop-first \
	--constraint 'node.role == manager' \
	"$IMAGE"

log "waiting for the dashboard"
i=0
until curl -fsS -o /dev/null http://localhost:3000 2>/dev/null || [ "$i" -ge 60 ]; do
	i=$((i + 1))
	sleep 5
done
[ "$i" -lt 60 ] || fail "dashboard did not come up — logs: docker service logs $SERVICE"

IP=$(hostname -I | awk '{print $1}')
log "done"
echo "Dashboard: http://$IP:3000"
echo "Logs:      docker service logs $SERVICE -f"
echo "Update:    sudo bash $INSTALL_DIR/scripts/update-source.sh"
