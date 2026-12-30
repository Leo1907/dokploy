#!/bin/sh
# Create or update the review-agent Docker Swarm service on a running
# Dokploy host, so an upgrade is one command.
#
#   ./deploy.sh [--image dokploy/review-agent:latest]
#
# Required environment (or export beforehand):
#   AGENT_TOKEN                 shared secret with the panel (Bearer + HMAC)
#   AGENT_ALLOWED_ROOT          e.g. /etc/dokploy/applications
#   AZURE_OPENAI_ENDPOINT       e.g. https://<resource>.openai.azure.com
#   AZURE_OPENAI_API_KEY
#   AZURE_OPENAI_DEPLOYMENT     e.g. gpt-4.1-mini
# Optional:
#   AGENT_TIMEOUT_MS, AGENT_MAX_CONCURRENCY, AGENT_MAX_TOTAL_CHARS, ...
#
# The panel needs matching env to call the agent:
#   docker service update \
#     --env-add AGENT_REVIEW_URL=http://dokploy-review-agent:8080 \
#     --env-add AGENT_REVIEW_TOKEN="$AGENT_TOKEN" \
#     --env-add AGENT_REVIEW_FAIL_MODE=open \
#     dokploy
#
# Idempotent: creates the service on first run, `docker service update` after.
set -eu

IMAGE="dokploy/review-agent:latest"
while [ "$#" -gt 0 ]; do
    case "$1" in
        --image)
            IMAGE="$2"
            shift 2
            ;;
        *)
            echo "unknown argument: $1" >&2
            exit 1
            ;;
    esac
done

for var in AGENT_TOKEN AGENT_ALLOWED_ROOT AZURE_OPENAI_ENDPOINT AZURE_OPENAI_API_KEY AZURE_OPENAI_DEPLOYMENT; do
    if [ -z "$(eval "printf '%s' \"\${$var:-}\"")" ]; then
        echo "missing required environment variable: $var" >&2
        exit 1
    fi
done

ENV_ARGS=""
for var in AGENT_TOKEN AGENT_ALLOWED_ROOT AZURE_OPENAI_ENDPOINT AZURE_OPENAI_API_KEY AZURE_OPENAI_DEPLOYMENT AGENT_TIMEOUT_MS AGENT_MAX_CONCURRENCY AGENT_MAX_TOTAL_CHARS; do
    value="$(eval "printf '%s' \"\${$var:-}\"")"
    if [ -n "$value" ]; then
        ENV_ARGS="$ENV_ARGS -e $var=$value"
    fi
done

if docker service inspect dokploy-review-agent >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    docker service update \
        --detach \
        --image "$IMAGE" \
        --with-registry-auth \
        $ENV_ARGS \
        dokploy-review-agent
    echo "review-agent updated to $IMAGE"
else
    # shellcheck disable=SC2086
    docker service create \
        --name dokploy-review-agent \
        --replicas 1 \
        --network dokploy-network \
        --constraint 'node.role == manager' \
        --mount type=bind,source=/etc/dokploy/applications,target=/etc/dokploy/applications,readonly \
        $ENV_ARGS \
        "$IMAGE"
    echo "review-agent created: $IMAGE"
fi
