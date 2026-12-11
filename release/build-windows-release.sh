#!/usr/bin/env bash
set -euo pipefail

# Build the portable Windows x64 release.
# Requires: curl, unzip, zip, sha256sum (Linux/macOS build host only).

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="$(cd "$ROOT/.." && pwd)/dist"
CACHE="$(cd "$ROOT/.." && pwd)/.release-cache"
NODE_VERSION="${NODE_VERSION:-v24.22.1}"
NODE_DIR="node-${NODE_VERSION}-win-x64"
STAGE="$DIST/XCB-CAN-Studio-Windows"
ZIPFILE="$DIST/XCB-CAN-Studio-Windows-x64.zip"

if [ ! -f "$ROOT/ecu_def/ecu.zip" ]; then
  echo "ERROR: missing $ROOT/ecu_def/ecu.zip" >&2
  exit 1
fi

mkdir -p "$DIST" "$CACHE"
rm -rf "$STAGE" "$ZIPFILE"
mkdir -p "$STAGE/app" "$STAGE/workspace"

echo "==> Copying application files"
cp -a "$ROOT/server.js" "$ROOT/launcher.js" "$ROOT/package.json" "$ROOT/DDT4ALL.md" "$STAGE/app/"
cp -a "$ROOT/public" "$STAGE/app/public"
cp -a "$ROOT/lib" "$STAGE/app/lib"
cp -a "$ROOT/ecu_def" "$STAGE/app/ecu_def"
find "$STAGE/app" -type d -name "__pycache__" -prune -exec rm -rf {} +
find "$STAGE/app" -type f -name "*.pyc" -delete

if [ -f "$ROOT/../ODB.md" ]; then cp "$ROOT/../ODB.md" "$STAGE/ODB.md"; fi
if [ -f "$ROOT/../DOCUMENTATION.md" ]; then cp "$ROOT/../DOCUMENTATION.md" "$STAGE/DOCUMENTATION.md"; fi

cp "$ROOT/release/README-Windows.txt" "$STAGE/README-Windows.txt"
cp "$ROOT/release/Start XCB CAN Studio.bat" "$STAGE/Start XCB CAN Studio.bat"
cp "$ROOT/release/workspace-README.txt" "$STAGE/workspace/README.txt"

echo "==> Fetching Node.js $NODE_VERSION Windows x64 runtime"
NODE_ZIP="$CACHE/$NODE_DIR.zip"
SHASUMS="$CACHE/SHASUMS256.txt"
if [ ! -f "$NODE_ZIP" ]; then
  curl -L --fail -o "$NODE_ZIP" "https://nodejs.org/dist/$NODE_VERSION/$NODE_DIR.zip"
fi
if [ ! -f "$SHASUMS" ]; then
  curl -L --fail -o "$SHASUMS" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
fi
EXPECTED="$(grep " ${NODE_DIR}.zip$" "$SHASUMS" | awk '{print $1}')"
if [ -z "$EXPECTED" ]; then
  echo "ERROR: no checksum found for $NODE_DIR.zip" >&2
  exit 1
fi
ACTUAL="$(sha256sum "$NODE_ZIP" | awk '{print $1}')"
if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "ERROR: Node.js archive checksum mismatch" >&2
  echo "expected $EXPECTED" >&2
  echo "actual   $ACTUAL" >&2
  exit 1
fi

unzip -p "$NODE_ZIP" "$NODE_DIR/node.exe" > "$STAGE/node.exe"
unzip -p "$NODE_ZIP" "$NODE_DIR/LICENSE" > "$STAGE/node-LICENSE.txt"
chmod 755 "$STAGE/node.exe"

cat > "$STAGE/BUILD-INFO.txt" <<INFO
XCB CAN Studio 1.0.0
Build date: $(date -u +"%Y-%m-%dT%H:%M:%SZ")
Target: Windows x64
Node.js runtime: $NODE_VERSION
Node.js archive SHA-256: $EXPECTED
INFO

echo "==> Creating ZIP"
cd "$DIST"
zip -r -q -9 "$(basename "$ZIPFILE")" "XCB-CAN-Studio-Windows"
echo "==> Done: $ZIPFILE"
ls -lh "$ZIPFILE"
