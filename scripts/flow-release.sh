#!/usr/bin/env bash
set +x
set -euo pipefail

TAG=${1:?release tag is required (e.g. flow-2026-12-30-00-15-00)}
[[ "$TAG" =~ ^[a-zA-Z0-9_.-]+$ ]] || { echo "Invalid release tag: $TAG" >&2; exit 64; }
[[ "$TAG" != "latest" && "$TAG" != "local" ]] || { echo "Refusing mutable tag: $TAG" >&2; exit 64; }

DEPLOY_HOST="${DEPLOY_HOST:-115.238.185.191}"
DEPLOY_USER="${DEPLOY_USER:-root}"
DEPLOY_HOST_KEY="${DEPLOY_HOST_KEY:-115.238.185.191 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAJ3Q8/iPnDkXR7jfmtWK/GIzELk93Wz5u9xZY5vD7cl}"

if [[ -z "${DEPLOY_SSH_KEY_BASE64:-}" ]]; then
  echo "DEPLOY_SSH_KEY_BASE64 secret variable is required" >&2
  exit 1
fi

if ! command -v ssh >/dev/null 2>&1; then
  if command -v yum >/dev/null 2>&1; then
    yum install -y -q openssh-clients
  elif command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-client
  else
    echo "ssh client is not installed and no supported package manager found" >&2
    exit 1
  fi
fi

TMPDIR=$(mktemp -d)
chmod 700 "$TMPDIR"
trap 'rm -rf "$TMPDIR"' EXIT

printf '%s' "$DEPLOY_SSH_KEY_BASE64" | tr -d '[:space:]' | base64 -d > "$TMPDIR/deploy_key"
chmod 600 "$TMPDIR/deploy_key"

printf '%s\n' "$DEPLOY_HOST_KEY" > "$TMPDIR/known_hosts"
chmod 600 "$TMPDIR/known_hosts"

GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
echo "[flow-release] Triggering production deployment on ${DEPLOY_HOST} for release tag ${TAG} (commit ${GIT_SHA})..."
ssh \
  -i "$TMPDIR/deploy_key" \
  -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$TMPDIR/known_hosts" \
  -o BatchMode=yes \
  -o ConnectTimeout=20 \
  -o ServerAliveInterval=15 \
  -o ServerAliveCountMax=20 \
  "${DEPLOY_USER}@${DEPLOY_HOST}" \
  "deploy ${TAG}"
