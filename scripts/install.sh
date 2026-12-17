#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="$HOME/.gemini/config/plugins/agy-codex-sync"

echo "Installing agy-codex-sync (agy&codex同步) from $SOURCE_DIR -> $TARGET_DIR"
mkdir -p "$TARGET_DIR"

for item in plugin.json logo.svg README.md sidecars skills; do
  if [ -e "$SOURCE_DIR/$item" ]; then
    rm -rf "$TARGET_DIR/$item"
    cp -R "$SOURCE_DIR/$item" "$TARGET_DIR/$item"
  fi
done

echo "Installed successfully to: $TARGET_DIR"
echo "Restart or reload Antigravity plugins if the sidecar panel does not appear immediately."
