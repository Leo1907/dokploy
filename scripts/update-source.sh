#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

INSTALL_DIR="/opt/leo-dokploy"
BRANCH=""
IMAGE=""
SERVICE="dokploy"
DB_SERVICE="dokploy-postgres"
AGENT_SERVICE="dokploy-review-agent"
AGENT_IMAGE=""
BACKUP_DIR="/root/dokploy-backups"

fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
warn() { printf '\nWARNING: %s\n' "$*" >&2; }
log() { printf '\n== %s ==\n' "$*"; }

while [[ $# -gt 0 ]]; do
	case "$1" in
		--dir)
			[[ $# -ge 2 ]] || fail "--dir requires a path"
			INSTALL_DIR="$2"
			shift 2
			;;
		--branch)
			[[ $# -ge 2 ]] || fail "--branch requires a name"
			BRANCH="$2"
			shift 2
			;;
		*)
			fail "unknown argument: $1"
			;;
	esac
done

[[ "$(id -u)" -eq 0 ]] || fail "run as root (sudo)"
[[ -d "$INSTALL_DIR/.git" || -f "$INSTALL_DIR/.git" ]] || fail "not a git checkout: $INSTALL_DIR"

for cmd in docker git curl; do
	command -v "$cmd" >/dev/null 2>&1 || fail "required command not found: $cmd"
done

docker info >/dev/null || fail "Docker is unavailable"
docker service inspect "$SERVICE" >/dev/null || fail "Swarm service not found: $SERVICE"
docker service inspect "$DB_SERVICE" >/dev/null || fail "Swarm service not found: $DB_SERVICE"
docker network inspect dokploy-network >/dev/null || fail "Swarm network not found: dokploy-network"

NODE_COUNT="$(docker node ls -q | wc -l | tr -d '[:space:]')"
[[ "$NODE_COUNT" == "1" ]] || fail "local image deployment requires a single-node Swarm; found $NODE_COUNT nodes"

OLD_IMAGE="$(docker service inspect "$SERVICE" --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}')"
[[ -n "$OLD_IMAGE" ]] || fail "could not read the current Dokploy image"
curl -fsS -o /dev/null http://127.0.0.1:3000/api/trpc/settings.health ||
	fail "current Dokploy dashboard is unhealthy; refusing to update"

GIT_OWNER_UID="$(stat -c '%u' "$INSTALL_DIR/.git")"
GIT_PREFIX=()
if [[ "$GIT_OWNER_UID" != "0" ]]; then
	command -v runuser >/dev/null 2>&1 || fail "runuser is required to fetch as the checkout owner"
	GIT_OWNER="$(getent passwd "$GIT_OWNER_UID" | cut -d: -f1)"
	[[ -n "$GIT_OWNER" ]] || fail "could not identify checkout owner"
	GIT_PREFIX=(runuser -u "$GIT_OWNER" --)
fi

git_in_repo() { "${GIT_PREFIX[@]}" git -C "$INSTALL_DIR" "$@"; }

BRANCH="${BRANCH:-$(git_in_repo branch --show-current)}"
[[ -n "$BRANCH" ]] || fail "checkout is detached; specify --branch"

log "checking source without overwriting local files"
git_in_repo fetch --quiet origin "$BRANCH" || fail "could not fetch origin/$BRANCH"
LOCAL_COMMIT="$(git_in_repo rev-parse HEAD)"
REMOTE_COMMIT="$(git_in_repo rev-parse "origin/$BRANCH")"
[[ "$LOCAL_COMMIT" == "$REMOTE_COMMIT" ]] || fail "checkout differs from origin/$BRANCH; update it as its owner, then rerun"
STAMP="$(date +%Y%m%d-%H%M%S)-$$"
IMAGE="leo-dokploy:${LOCAL_COMMIT:0:12}-${STAMP}"
AGENT_IMAGE="leo-review-agent:${LOCAL_COMMIT:0:12}-${STAMP}"

REVIEW_ENV_FILE="$INSTALL_DIR/scripts/review-gate.env"
DOCKERIGNORE="$INSTALL_DIR/.dockerignore"
if [[ ! -f "$DOCKERIGNORE" ]]; then
	: > "$DOCKERIGNORE"
fi
if ! grep -Fxq 'scripts/review-gate.env' "$DOCKERIGNORE"; then
	printf '\nscripts/review-gate.env\n' >> "$DOCKERIGNORE"
fi
grep -Fxq 'scripts/review-gate.env' "$DOCKERIGNORE" || fail "review-gate env is not excluded from the Docker build context"

unset AGENT_TOKEN AZURE_OPENAI_ENDPOINT AZURE_OPENAI_API_KEY AZURE_OPENAI_DEPLOYMENT
unset AGENT_REVIEW_URL AGENT_REVIEW_TOKEN AGENT_REVIEW_TIMEOUT_MS AGENT_REVIEW_FAIL_MODE
unset AGENT_TIMEOUT_MS AGENT_ALLOWED_ROOT AGENT_MAX_CONCURRENCY AGENT_MAX_TOTAL_CHARS

if [[ -e "$REVIEW_ENV_FILE" ]]; then
	[[ -f "$REVIEW_ENV_FILE" && ! -L "$REVIEW_ENV_FILE" ]] || fail "review-gate env must be a regular, non-symlink file"
	chmod 600 "$REVIEW_ENV_FILE"
	while IFS= read -r line || [[ -n "$line" ]]; do
		line="${line%$'\r'}"
		[[ "$line" =~ ^[[:space:]]*($|#) ]] && continue
		[[ "$line" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || fail "invalid line in review-gate env"
		key="${BASH_REMATCH[1]}"
		value="${BASH_REMATCH[2]}"
		if [[ "$value" =~ ^\"(.*)\"$ ]]; then
			value="${BASH_REMATCH[1]}"
		elif [[ "$value" =~ ^\'(.*)\'$ ]]; then
			value="${BASH_REMATCH[1]}"
		fi
		case "$key" in
			AGENT_TOKEN|AZURE_OPENAI_ENDPOINT|AZURE_OPENAI_API_KEY|AZURE_OPENAI_DEPLOYMENT|\
			AGENT_REVIEW_URL|AGENT_REVIEW_TOKEN|AGENT_REVIEW_TIMEOUT_MS|AGENT_REVIEW_FAIL_MODE|\
			AGENT_TIMEOUT_MS|AGENT_ALLOWED_ROOT|AGENT_MAX_CONCURRENCY|AGENT_MAX_TOTAL_CHARS)
				printf -v "$key" '%s' "$value"
				;;
			*)
				fail "unsupported setting in review-gate env: $key"
				;;
		esac
	done < "$REVIEW_ENV_FILE"
fi

REVIEW_CONFIGURED=0
if [[ -n "${AGENT_TOKEN:-}" && -n "${AZURE_OPENAI_ENDPOINT:-}" && -n "${AZURE_OPENAI_API_KEY:-}" ]]; then
	REVIEW_CONFIGURED=1
	AGENT_REVIEW_URL="${AGENT_REVIEW_URL:-http://${AGENT_SERVICE}:8080}"
	if [[ -n "${AGENT_REVIEW_TOKEN:-}" && "$AGENT_REVIEW_TOKEN" != "$AGENT_TOKEN" ]]; then
		warn "AGENT_REVIEW_TOKEN differs from AGENT_TOKEN; using AGENT_TOKEN for both services"
	fi
	AGENT_REVIEW_TOKEN="${AGENT_TOKEN}"
	AGENT_REVIEW_TIMEOUT_MS="${AGENT_REVIEW_TIMEOUT_MS:-600000}"
	AGENT_REVIEW_FAIL_MODE="${AGENT_REVIEW_FAIL_MODE:-open}"
	case "$AGENT_REVIEW_FAIL_MODE" in
		open|closed) ;;
		*) warn "invalid fail mode; using open"; AGENT_REVIEW_FAIL_MODE="open" ;;
	esac
else
	warn "review-agent credentials are incomplete; Dokploy will still be updated without the review gate"
fi

install -d -m 700 "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

log "backing up current service and database"
docker service inspect "$SERVICE" > "$BACKUP_DIR/service-$STAMP.json"
docker service inspect "$DB_SERVICE" > "$BACKUP_DIR/postgres-service-$STAMP.json"
printf '%s\n' "$OLD_IMAGE" > "$BACKUP_DIR/image-$STAMP.txt"
if [[ -d /etc/dokploy ]]; then
	tar --exclude='*.sock' -C /etc -czf "$BACKUP_DIR/etc-dokploy-$STAMP.tar.gz" dokploy
fi

PG_CONTAINER="$(docker ps --filter "label=com.docker.swarm.service.name=$DB_SERVICE" --format '{{.ID}}' | head -n 1)"
[[ -n "$PG_CONTAINER" ]] || fail "Postgres container not found; refusing to update without a database backup"
docker exec "$PG_CONTAINER" sh -c \
	'export PGPASSWORD="$(cat /run/secrets/postgres_password)"; exec pg_dump -Fc -U dokploy -d dokploy' \
	> "$BACKUP_DIR/database-$STAMP.dump" || fail "database backup failed; refusing to update"
[[ -s "$BACKUP_DIR/database-$STAMP.dump" ]] || fail "database backup is empty; refusing to update"

log "building Dokploy image"
docker build -t "$IMAGE" "$INSTALL_DIR" || fail "Dokploy image build failed; live services were not changed"

log "updating Dokploy service"
PANEL_REVIEW_ARGS=()
if [[ "$REVIEW_CONFIGURED" -eq 1 ]]; then
	PANEL_REVIEW_ARGS+=(
		--env-add "AGENT_REVIEW_URL=${AGENT_REVIEW_URL}"
		--env-add "AGENT_REVIEW_TOKEN=${AGENT_REVIEW_TOKEN}"
		--env-add "AGENT_REVIEW_TIMEOUT_MS=${AGENT_REVIEW_TIMEOUT_MS}"
		--env-add "AGENT_REVIEW_FAIL_MODE=${AGENT_REVIEW_FAIL_MODE}"
	)
else
	PANEL_REVIEW_ARGS+=(
		--env-rm AGENT_REVIEW_URL
		--env-rm AGENT_REVIEW_TOKEN
		--env-rm AGENT_REVIEW_TIMEOUT_MS
		--env-rm AGENT_REVIEW_FAIL_MODE
	)
fi

if ! docker service update --image "$IMAGE" "${PANEL_REVIEW_ARGS[@]}" "$SERVICE"; then
	current_image="$(docker service inspect "$SERVICE" --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' 2>/dev/null || true)"
	if [[ "$current_image" != "$OLD_IMAGE" ]]; then
		warn "Dokploy service update failed after changing its image; attempting rollback"
		docker service update --rollback "$SERVICE" ||
			docker service update --image "$OLD_IMAGE" "$SERVICE" ||
			warn "automatic image rollback failed"
	fi
	fail "Dokploy update failed; inspect service logs and the backup in $BACKUP_DIR"
fi

wait_for_dashboard() {
	expected_image="$1"
	for ((i = 0; i < 60; i++)); do
		replicas="$(docker service ls --format '{{.Name}} {{.Replicas}}' |
			awk -v name="$SERVICE" '$1 == name {print $2}')"
		image="$(docker service inspect "$SERVICE" --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' 2>/dev/null || true)"
		if [[ "$replicas" == "1/1" && "$image" == "$expected_image" ]] &&
			curl -fsS -o /dev/null http://127.0.0.1:3000/api/trpc/settings.health; then
			return 0
		fi
		sleep 5
	done
	return 1
}

if ! wait_for_dashboard "$IMAGE"; then
	warn "new Dokploy image did not become healthy; attempting image rollback"
	if docker service update --rollback "$SERVICE" ||
		docker service update --image "$OLD_IMAGE" "$SERVICE"; then
		wait_for_dashboard "$OLD_IMAGE" || warn "rollback was issued but the old dashboard is not healthy yet"
	else
		warn "automatic image rollback failed; check docker service ps $SERVICE"
	fi
	fail "Dokploy did not become healthy; database backup: $BACKUP_DIR/database-$STAMP.dump"
fi

if [[ "$REVIEW_CONFIGURED" -eq 1 ]]; then
	AGENT_ENV_ARGS=(
		-e "AGENT_TOKEN=${AGENT_TOKEN}"
		-e "AGENT_ALLOWED_ROOT=${AGENT_ALLOWED_ROOT:-/etc/dokploy/applications}"
		-e "AZURE_OPENAI_ENDPOINT=${AZURE_OPENAI_ENDPOINT}"
		-e "AZURE_OPENAI_API_KEY=${AZURE_OPENAI_API_KEY}"
		-e "AZURE_OPENAI_DEPLOYMENT=${AZURE_OPENAI_DEPLOYMENT:-gpt-4.1-mini}"
	)
	[[ -n "${AGENT_TIMEOUT_MS:-}" ]] && AGENT_ENV_ARGS+=(-e "AGENT_TIMEOUT_MS=${AGENT_TIMEOUT_MS}")
	[[ -n "${AGENT_MAX_CONCURRENCY:-}" ]] && AGENT_ENV_ARGS+=(-e "AGENT_MAX_CONCURRENCY=${AGENT_MAX_CONCURRENCY}")
	[[ -n "${AGENT_MAX_TOTAL_CHARS:-}" ]] && AGENT_ENV_ARGS+=(-e "AGENT_MAX_TOTAL_CHARS=${AGENT_MAX_TOTAL_CHARS}")

	log "building and starting review agent (best effort)"
	if docker build -t "$AGENT_IMAGE" "$INSTALL_DIR/apps/review-agent"; then
		agent_synced=0
		if docker service inspect "$AGENT_SERVICE" >/dev/null 2>&1; then
			if docker service update --image "$AGENT_IMAGE" "${AGENT_ENV_ARGS[@]}" "$AGENT_SERVICE"; then
				agent_synced=1
			else
				warn "review agent update failed; Dokploy update succeeded (review fail mode: $AGENT_REVIEW_FAIL_MODE)"
			fi
		elif docker service create \
			--name "$AGENT_SERVICE" \
			--replicas 1 \
			--network dokploy-network \
			--constraint 'node.role == manager' \
			--mount type=bind,source=/etc/dokploy/applications,target=/etc/dokploy/applications,readonly \
			"${AGENT_ENV_ARGS[@]}" \
			"$AGENT_IMAGE" >/dev/null; then
			agent_synced=1
		else
			warn "review agent creation failed; Dokploy update succeeded (review fail mode: $AGENT_REVIEW_FAIL_MODE)"
		fi

		if [[ "$agent_synced" -eq 1 ]]; then
			agent_healthy=0
			for ((j = 0; j < 20; j++)); do
				if docker run --rm --network dokploy-network --entrypoint curl "$IMAGE" \
					-fsS -o /dev/null "http://${AGENT_SERVICE}:8080/healthz" >/dev/null 2>&1; then
					agent_healthy=1
					break
				fi
				sleep 3
			done
			if [[ "$agent_healthy" -eq 1 ]]; then
				log "review agent is healthy"
			else
				warn "review agent is not healthy; Dokploy update succeeded (review fail mode: $AGENT_REVIEW_FAIL_MODE)"
			fi
		fi
	else
		warn "review agent image build failed; Dokploy update succeeded (review fail mode: $AGENT_REVIEW_FAIL_MODE)"
	fi
else
	log "review agent is not configured; Dokploy update completed without it"
fi

log "update complete"
printf 'Running image: %s\n' "$IMAGE"
printf 'Source commit: %s\n' "$LOCAL_COMMIT"
printf 'Backups: %s\n' "$BACKUP_DIR"
