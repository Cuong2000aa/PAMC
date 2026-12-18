#!/usr/bin/env bash
# Install html-design-reader for Codex (~/.agents/skills) and Cursor (~/.cursor/skills).
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
install_one() {
  local dest="$1"
  mkdir -p "$(dirname "$dest")"
  rm -rf "$dest"
  cp -R "$SRC" "$dest"
  echo "Installed → $dest"
}

USER_AGENTS="$HOME/.agents/skills/html-design-reader"
USER_CURSOR="$HOME/.cursor/skills/html-design-reader"

if mkdir -p "$HOME/.agents/skills" 2>/dev/null; then
  install_one "$USER_AGENTS"
else
  echo "WARN: cannot write $HOME/.agents/skills — use workspace copy: $SRC"
fi

if mkdir -p "$HOME/.cursor/skills" 2>/dev/null; then
  install_one "$USER_CURSOR"
else
  echo "WARN: cannot write $HOME/.cursor/skills"
fi

echo "Workspace skill remains at: $SRC"
