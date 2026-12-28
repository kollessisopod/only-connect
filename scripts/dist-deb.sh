#!/usr/bin/env sh
# Build the x64 Debian package using the same Docker toolchain as dist-win.sh.
# No Node installation is needed on the host.
# Usage: scripts/dist-deb.sh -> desktop/release/OnlineConnect-<version>-amd64.deb
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE="${IMAGE:-electronuserland/builder:22-wine}"

echo "--- building the Debian package in $IMAGE"
docker run --rm \
  -v "$ROOT":/project \
  -v oc-npm-cache:/root/.npm \
  -v oc-electron-cache:/root/.cache/electron \
  -v oc-electron-builder-cache:/root/.cache/electron-builder \
  -e ELECTRON_CACHE=/root/.cache/electron \
  -e ELECTRON_BUILDER_CACHE=/root/.cache/electron-builder \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  -w /project \
  "$IMAGE" sh -c '
    set -eu
    # Everything npm / electron-builder wrote belongs to the host user afterwards, not root.
    trap "chown -R $HOST_UID:$HOST_GID /project/node_modules /project/*/node_modules /project/packages/*/node_modules /project/*/dist /project/packages/*/dist /project/desktop/release 2>/dev/null || true" EXIT
    echo "--- node $(node --version), npm $(npm --version)"
    echo "--- npm ci"
    if ! npm ci --no-audit --no-fund; then
      echo "--- npm ci failed (stale package-lock.json?), falling back to npm install"
      npm install --no-audit --no-fund
    fi
    echo "--- npm run build (shared, api, client)"
    npm run build
    echo "--- npm run build -w desktop"
    npm run build -w desktop
    echo "--- npm run dist:deb -w desktop"
    npm run dist:deb -w desktop
  '

DEB="$(ls -t "$ROOT"/desktop/release/OnlineConnect-*.deb 2>/dev/null | head -n 1 || true)"
if [ -z "$DEB" ]; then
  echo "no OnlineConnect-*.deb found under desktop/release" >&2
  exit 1
fi
SIZE="$(du -h "$DEB" | cut -f1)"
echo "--- built $DEB ($SIZE)"
