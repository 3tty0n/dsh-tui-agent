#!/bin/sh
# Link bin/mcp-agent-postbox.js into a bin directory (default: ~/.local/bin).
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BIN_DIR=${1:-"$HOME/.local/bin"}

mkdir -p "$BIN_DIR"
ln -sfn "$ROOT/bin/mcp-agent-postbox.js" "$BIN_DIR/mcp-agent-postbox"
printf '%s\n' "linked $BIN_DIR/mcp-agent-postbox -> $ROOT/bin/mcp-agent-postbox.js"
