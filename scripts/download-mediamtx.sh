#!/usr/bin/env bash
# Download official MediaMTX binary into bin/mediamtx
set -euo pipefail

VERSION="${MEDIAMTX_VERSION:-v1.11.3}"
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ARCH="$(uname -m)"

case "$ARCH" in
  aarch64|arm64) MTX_ARCH="linux_arm64v8" ;;
  x86_64|amd64)  MTX_ARCH="linux_amd64" ;;
  *)
    echo "Unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

URL="https://github.com/bluenviron/mediamtx/releases/download/${VERSION}/mediamtx_${VERSION}_${MTX_ARCH}.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading MediaMTX ${VERSION} (${MTX_ARCH})..."
curl -fL "$URL" -o "$TMP/mediamtx.tar.gz"
tar -xzf "$TMP/mediamtx.tar.gz" -C "$TMP"

mkdir -p "$ROOT/bin"
install -m 0755 "$TMP/mediamtx" "$ROOT/bin/mediamtx"
if [ -f "$TMP/LICENSE" ]; then
  cp "$TMP/LICENSE" "$ROOT/bin/MediaMTX-LICENSE"
fi
echo "Installed $ROOT/bin/mediamtx"
