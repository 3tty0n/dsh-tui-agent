#!/bin/sh
# Link bin/dsh-tui-agent.js into a bin directory (default: ~/.local/bin).
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BIN_DIR=${1:-"$HOME/.local/bin"}

mkdir -p "$BIN_DIR"
ln -sfn "$ROOT/bin/dsh-tui-agent.js" "$BIN_DIR/dsh-tui-agent"
printf '%s\n' "linked $BIN_DIR/dsh-tui-agent -> $ROOT/bin/dsh-tui-agent.js"
