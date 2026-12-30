#!/bin/sh
# Review Gate installer/updater — covers BOTH sides of the feature:
#
#   1. dokploy panel service  : new image + AGENT_REVIEW_* env (migration 0229
#      runs automatically when the new container starts).
#   2. review-agent service   : created on first run, `docker service update`
#      afterwards — idempotent, same command to install and to upgrade.
#
# Usage:
#   ./review-gate.sh                 # update panel + agent (defaults below)
#   ./review-gate.sh agent           # agent only
#   ./review-gate.sh panel           # panel only
#   PANEL_IMAGE=dokploy/dokploy:v0.32.2 AGENT_IMAGE=dokploy/review-agent:latest \
#     AGENT_TOKEN=... AZURE_OPENAI_ENDPOINT=... AZURE_OPENAI_API_KEY=... \
#     AZURE_OPENAI_DEPLOYMENT=gpt-4.1-mini ./review-gate.sh
#
# Feature off = stop here. With AGENT_REVIEW_URL unset on the panel the
# behaviour is identical to stock Dokploy.
set -eu

TARGET="${1:-all}"
case "$TARGET" in
    all|panel|agent) ;;
    *)
        echo "usage: $0 [all|panel|agent]" >&2
        exit 1
        ;;
esac

# --- configuration -----------------------------------------------------------
PANEL_SERVICE="${PANEL_SERVICE:-dokploy}"
AGENT_SERVICE="${AGENT_SERVICE:-dokploy-review-agent}"
NETWORK="${NETWORK:-dokploy-network}"
APPS_ROOT="${APPS_ROOT:-/etc/dokploy/applications}"

PANEL_IMAGE="${PANEL_IMAGE:-}"
AGENT_IMAGE="${AGENT_IMAGE:-dokploy/review-agent:latest}"

# Panel -> agent
AGENT_REVIEW_URL="${AGENT_REVIEW_URL:-http://${AGENT_SERVICE}:8080}"
AGENT_REVIEW_TOKEN="${AGENT_REVIEW_TOKEN:-${AGENT_TOKEN:-}}"
AGENT_REVIEW_TIMEOUT_MS="${AGENT_REVIEW_TIMEOUT_MS:-120000}"
AGENT_REVIEW_FAIL_MODE="${AGENT_REVIEW_FAIL_MODE:-open}"

# Agent -> Azure + shared secret
AGENT_TOKEN="${AGENT_TOKEN:-}"
AGENT_ALLOWED_ROOT="${AGENT_ALLOWED_ROOT:-$APPS_ROOT}"
AZURE_OPENAI_ENDPOINT="${AZURE_OPENAI_ENDPOINT:-}"
AZURE_OPENAI_API_KEY="${AZURE_OPENAI_API_KEY:-}"
AZURE_OPENAI_DEPLOYMENT="${AZURE_OPENAI_DEPLOYMENT:-gpt-4.1-mini}"
AGENT_TIMEOUT_MS="${AGENT_TIMEOUT_MS:-}"
AGENT_MAX_CONCURRENCY="${AGENT_MAX_CONCURRENCY:-}"
AGENT_MAX_TOTAL_CHARS="${AGENT_MAX_TOTAL_CHARS:-}"

say() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

docker service inspect "$PANEL_SERVICE" >/dev/null 2>&1 \
    || die "panel service '$PANEL_SERVICE' not found - install Dokploy first (./install.sh)"

if [ "$TARGET" != "panel" ]; then
    for var in AGENT_TOKEN AZURE_OPENAI_ENDPOINT AZURE_OPENAI_API_KEY; do
        value="$(eval "printf '%s' \"\${$var:-}\"")"
        [ -n "$value" ] || die "missing required environment variable: $var"
    done
    [ -n "$PANEL_IMAGE" ] || [ "$TARGET" = "agent" ] ||
        die "set PANEL_IMAGE (e.g. dokploy/dokploy:<new tag>) or run '$0 agent'"
fi

collect_agent_env() {
    for var in AGENT_TOKEN AGENT_ALLOWED_ROOT AZURE_OPENAI_ENDPOINT \
        AZURE_OPENAI_API_KEY AZURE_OPENAI_DEPLOYMENT \
        AGENT_TIMEOUT_MS AGENT_MAX_CONCURRENCY AGENT_MAX_TOTAL_CHARS; do
        value="$(eval "printf '%s' \"\${$var:-}\"")"
        [ -n "$value" ] && printf '%s\n' "-e $var=$value"
    done
}

# --- agent -------------------------------------------------------------------
update_agent() {
    say "==> review-agent ($AGENT_SERVICE, image $AGENT_IMAGE)"
    ENV_ARGS="$(collect_agent_env | tr '\n' ' ')"
    if docker service inspect "$AGENT_SERVICE" >/dev/null 2>&1; then
        # shellcheck disable=SC2086
        docker service update \
            --detach \
            --image "$AGENT_IMAGE" \
            --with-registry-auth \
            $ENV_ARGS \
            "$AGENT_SERVICE"
    else
        # shellcheck disable=SC2086
        docker service create \
            --name "$AGENT_SERVICE" \
            --replicas 1 \
            --network "$NETWORK" \
            --constraint 'node.role == manager' \
            --mount type=bind,source="$APPS_ROOT",target=/etc/dokploy/applications,readonly \
            $ENV_ARGS \
            "$AGENT_IMAGE" >/dev/null
    fi
    say "    done (service '$AGENT_SERVICE' on '$NETWORK', '$APPS_ROOT' mounted read-only)"
}

# --- panel -------------------------------------------------------------------
update_panel() {
    say "==> panel ($PANEL_SERVICE, image $PANEL_IMAGE)"
    # shellcheck disable=SC2086
    docker service update \
        --detach \
        --image "$PANEL_IMAGE" \
        --with-registry-auth \
        --update-order stop-first \
        --env-add "AGENT_REVIEW_URL=$AGENT_REVIEW_URL" \
        --env-add "AGENT_REVIEW_TOKEN=$AGENT_REVIEW_TOKEN" \
        --env-add "AGENT_REVIEW_TIMEOUT_MS=$AGENT_REVIEW_TIMEOUT_MS" \
        --env-add "AGENT_REVIEW_FAIL_MODE=$AGENT_REVIEW_FAIL_MODE" \
        "$PANEL_SERVICE"
    say "    done - migration runs on start; existing rows get reviewStatus=NULL (no-op)"
}

case "$TARGET" in
    panel) update_panel ;;
    agent) update_agent ;;
    all)
        update_agent
        update_panel
        ;;
esac

say ""
say "Verify:"
say "  docker service ps $PANEL_SERVICE --no-trunc | tail -3"
[ "$TARGET" = "panel" ] ||
    say "  docker run --rm --network $NETWORK curlimages/curl -s http://$AGENT_SERVICE:8080/healthz"
say ""
say "Rollback:"
say "  docker service update --rollback $PANEL_SERVICE   # reviewStatus/reviewId are nullable, old image keeps running"
[ "$TARGET" = "panel" ] || say "  docker service rm $AGENT_SERVICE                  # panel fails open/closed per AGENT_REVIEW_FAIL_MODE"
