#!/usr/bin/env bash
set -euo pipefail

# Render cluster.toml from environment variables, validate via virtax-install --dry-run, and deploy.
# Usage:
#   NODE1_IP=... NODE2_IP=... ./deploy/setup-cluster.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_TOML="${OUT_TOML:-$ROOT_DIR/cluster.toml}"

: "${NODE1_IP:?Set NODE1_IP (SSH host for control + worker-1)}"
: "${NODE2_IP:?Set NODE2_IP (SSH host for worker-2)}"
NODE1_PRIVATE_IP="${NODE1_PRIVATE_IP:-$NODE1_IP}"
NODE2_PRIVATE_IP="${NODE2_PRIVATE_IP:-$NODE2_IP}"
NODE1_PUBLIC_IP="${NODE1_PUBLIC_IP:-$NODE1_IP}"
SSH_USER="${SSH_USER:-ubuntu}"
WAN_IFACE="${WAN_IFACE:-eth0}"

if ! command -v vx >/dev/null 2>&1; then
  echo "Installing vx CLI..."
  curl -fsSL https://storage.googleapis.com/virtax-releases/install-vx.sh | sh
fi

sed \
  -e "s|__NODE1_IP__|$NODE1_IP|g" \
  -e "s|__NODE2_IP__|$NODE2_IP|g" \
  -e "s|__NODE1_PRIVATE_IP__|$NODE1_PRIVATE_IP|g" \
  -e "s|__NODE2_PRIVATE_IP__|$NODE2_PRIVATE_IP|g" \
  -e "s|__NODE1_PUBLIC_IP__|$NODE1_PUBLIC_IP|g" \
  -e "s|__SSH_USER__|$SSH_USER|g" \
  -e "s|__WAN_IFACE__|$WAN_IFACE|g" \
  "$SCRIPT_DIR/cluster.toml.tmpl" > "$OUT_TOML"

echo "Rendered $OUT_TOML"
echo "Before deploying, ensure shared storage ([cluster.worker.storage.target] or S3/GCS pool) is configured in $OUT_TOML."

if command -v virtax-install >/dev/null 2>&1; then
  virtax-install up "$OUT_TOML" --dry-run
  echo "Dry-run succeeded! Run: virtax-install up $OUT_TOML"
else
  echo "Note: virtax-install not found on PATH yet; download the Virtax release bundle for your OS to run 'virtax-install up $OUT_TOML'."
fi
