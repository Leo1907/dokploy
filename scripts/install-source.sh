#!/usr/bin/env bash
# Fresh-machine installer for the Leo fork of Dokploy, built and run from source.
#
# Usage (on the target Linux box):
#   sudo bash scripts/install-source.sh [--branch agent-review-gate] \
#       [--repo https://github.com/Leo1907/dokploy.git] [--dir /opt/leo-dokploy] \
#       [--registry https://registry.npmjs.org/] [--ca-file /path/to/corp-ca.pem]
#
# --ca-file is for corporate networks with SSL interception: installs the CA
# into the system trust store so node/git/docker downloads verify.
# Runs the stack in development mode (vite dev server + host-published
# postgres on 5432), managed by systemd as leo-dokploy.service.
set -euo pipefail

BRANCH="agent-review-gate"
REPO_URL="https://github.com/Leo1907/dokploy.git"
INSTALL_DIR="/opt/leo-dokploy"
REGISTRY="https://registry.npmjs.org/"
CA_FILE=""

while [[ $# -gt 0 ]]; do
	case "$1" in
		--branch) BRANCH="$2"; shift 2 ;;
		--repo) REPO_URL="$2"; shift 2 ;;
		--dir) INSTALL_DIR="$2"; shift 2 ;;
		--registry) REGISTRY="$2"; shift 2 ;;
		--ca-file) CA_FILE="$2"; shift 2 ;;
		*) echo "unknown arg: $1" >&2; exit 1 ;;
	esac
done

[[ "$(id -u)" -eq 0 ]] || { echo "run as root (sudo)"; exit 1; }
[[ -f /etc/os-release ]] && . /etc/os-release
echo "== installer: branch=$BRANCH repo=$REPO_URL dir=$INSTALL_DIR =="

log() { printf '\n\033[1;34m== %s ==\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31m!! %s\033[0m\n' "$*" >&2; exit 1; }

log "base packages"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y \
	curl ca-certificates git libatomic1 build-essential python3

if [[ -n "$CA_FILE" ]]; then
	log "installing corporate CA"
	cp "$CA_FILE" /usr/local/share/ca-certificates/leo-corp-ca.crt
	update-ca-certificates
	echo 'export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt' > /etc/profile.d/leo-ca.sh
	chmod +x /etc/profile.d/leo-ca.sh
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
if [[ "$(docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null)" != "active" ]]; then
	docker swarm init --advertise-addr "$(hostname -I | awk '{print $1}')" 2>/dev/null || docker swarm init
fi

log "node 26 + pnpm"
if ! command -v node >/dev/null 2>&1 || ! node --version | grep -q "v26.15.1"; then
	curl -fsSLO https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-x64.tar.xz
	tar -xJf node-v26.15.1-linux-x64.tar.xz -C /opt
	for b in node npm npx corepack; do
		ln -sf "/opt/node-v26.15.1-linux-x64/bin/$b" "/usr/local/bin/$b"
	done
	rm -f node-v26.15.1-linux-x64.tar.xz
fi
if ! command -v pnpm >/dev/null 2>&1; then
	npm i -g pnpm@10.34.9
	ln -sf /opt/node-v26.15.1-linux-x64/bin/pnpm /usr/local/bin/pnpm 2>/dev/null || true
fi
echo "node $(node --version) / pnpm $(pnpm --version)"

log "source code"
if [[ -d "$INSTALL_DIR/.git" ]]; then
	git -C "$INSTALL_DIR" fetch origin "$BRANCH"
	git -C "$INSTALL_DIR" checkout "$BRANCH"
	git -C "$INSTALL_DIR" reset --hard "origin/$BRANCH"
else
	git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

log "pnpm install"
(
	cd "$INSTALL_DIR"
	export npm_config_registry="$REGISTRY"
	pnpm install
)

log "provision swarm, traefik, postgres"
(
	cd "$INSTALL_DIR"
	export NODE_ENV=development
	pnpm --filter=dokploy exec tsx -r dotenv/config setup.ts
	cd apps/dokploy
	pnpm run migration:run
)

log "systemd service"
cat > /etc/systemd/system/leo-dokploy.service <<EOF
[Unit]
Description=Leo Dokploy (source build)
After=docker.service network-online.target
Wants=docker.service

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
Environment=NODE_ENV=development
Environment=NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
ExecStart=/usr/local/bin/pnpm --filter=dokploy run dev
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now leo-dokploy

sleep 8
systemctl is-active leo-dokploy >/dev/null || fail "service failed to start — check: journalctl -u leo-dokploy -n 50"

IP=$(hostname -I | awk '{print $1}')
log "done"
echo "Dashboard: http://$IP:3000"
echo "Logs:      journalctl -u leo-dokploy -f"
echo "Update:    sudo bash $INSTALL_DIR/scripts/update-source.sh"
