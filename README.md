# dsh-tui-agent

[日本語](README.ja.md)

A CLI and stdio MCP server that lets external coding agents (Claude Code, Codex, and any other MCP- or shell-capable agent) send prompts to already-running [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) sessions.

dsh-tui exposes each live Chat session on a local socket under `~/.dsh-tui/inject/` (a named pipe on Windows) and lists the endpoints in `~/.dsh-tui/inject/servers.json`. The wire format is newline-delimited JSON:

```json
{"type":"prompt.append","text":"run the tests"}
{"type":"command.execute","command":"prompt.submit"}
```

This package wraps that injection channel as a small zero-dependency Node.js tool, so agents can either shell out to `dsh-tui-agent send ...` or call its MCP tools.

## Requirements

- Node.js 20 or newer
- A running dsh-tui session (the injection channel ships in dsh-tui 0.21.x)

## Install

```sh
git clone git@github.com:3tty0n/dsh-tui-agent.git ~/src/github.com/3tty0n/dsh-tui-agent
~/src/github.com/3tty0n/dsh-tui-agent/install.sh
```

`install.sh` symlinks `bin/dsh-tui-agent.js` into `~/.local/bin/dsh-tui-agent`. Alternatively use `npm link` or `npm install -g .` from the checkout.

## CLI

```sh
dsh-tui-agent list [--json] [--all] [--cwd <dir>]
dsh-tui-agent send [options] [--] <text...>
dsh-tui-agent send --stdin [options]
dsh-tui-agent mcp
```

Examples:

```sh
# See which sessions are running and where.
dsh-tui-agent list

# Send from a directory whose path matches the target session's cwd.
dsh-tui-agent send "run the test suite and summarize failures"

# Pick by session id (exact or a unique prefix of 4+ characters) or pid.
dsh-tui-agent send --session 3f2a1 "review the latest diff"

# Multi-line input from stdin, or compose without submitting yet.
git diff | dsh-tui-agent send --cwd ~/src/app
dsh-tui-agent send --no-submit --session 3f2a1 "first part "
dsh-tui-agent send --submit-only --session 3f2a1
```

`send` options:

| Option | Meaning |
| --- | --- |
| `-s, --session <id>` | Target session id (exact or unique prefix of 4+ characters) |
| `--pid <pid>` | Target dsh-tui process id |
| `--cwd <dir>` | Target working directory (exact match after `realpath`; default: current directory) |
| `--no-submit` | Append text to the input box without submitting it |
| `--submit-only` | Submit the current input without appending text |
| `--stdin` | Read the message from standard input |
| `--timeout <ms>` | Socket write deadline (default: 3000) |
| `--json` | Print one JSON result on stdout |

Only one of `--session`, `--pid`, and `--cwd` may be given. Without a selector, the session whose cwd matches the current directory is used. If more than one session matches, the command fails with the candidates listed; pass `--session` to choose.

Exit codes: `0` success, `1` runtime/socket failure, `2` usage error, `3` session not found or ambiguous.

`list --all` also shows stale discovery records whose process or socket is gone.

## MCP server

`dsh-tui-agent mcp` speaks MCP over stdio (newline-delimited JSON-RPC 2.0) and exposes two tools:

- `list_sessions({ cwd? })` — live sessions with `session_id`, `pid`, `cwd`, `socket_path`, `started_at`, and `live`.
- `send_message({ message, session_id?, pid?, cwd?, submit? })` — append text to the target session's prompt input and submit it by default. Returns a JSON receipt once the socket write completes.

### Claude Code

```sh
claude mcp add --scope user dsh-tui -- "$HOME/.local/bin/dsh-tui-agent" mcp
```

### Codex

```sh
codex mcp add dsh-tui -- "$HOME/.local/bin/dsh-tui-agent" mcp
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.dsh-tui]
command = "/Users/you/.local/bin/dsh-tui-agent"
args = ["mcp"]
```

Any other MCP client can launch the same server with command `dsh-tui-agent` and arguments `["mcp"]` (use an absolute path when the client does not inherit your shell `PATH`). Agents without MCP support can call the CLI through their shell tool.

If the MCP process runs inside a project directory, `send_message` without a selector targets the session with that cwd. Calling `list_sessions` first and passing `session_id` avoids ambiguity when several sessions share a directory.

## Behavior and limits

- **One-way delivery.** A successful send means the newline-delimited JSON was written to the session's injection socket. There is no reply channel: the target's model output, acceptance, and completion are not returned by the CLI or MCP tools.
- **Prompt input path.** `send` appends text to the composer and submits it through dsh-tui's prompt input. dsh-tui's `!`/`!!` shell-command prefixes still run locally in the target session; slash commands are submitted as ordinary prompt text rather than executed as TUI slash commands.
- **Discovery.** Live sessions are those in `~/.dsh-tui/inject/servers.json` whose pid is alive and whose socket exists. Override the directory with `DSH_TUI_INJECT_DIR`.
- **Payload limits.** Text must contain non-whitespace and be at most 1 MiB of UTF-8. Each message is one JSON line, so newlines inside the text are JSON-escaped.
- **Security.** The socket is local to your user account (~/.dsh-tui is created by dsh-tui). Anything that can connect to it can type into the session, so keep the socket directory private.

## Development

```sh
npm test
```

The tests use Node's built-in test runner with mock Unix sockets and need no dependencies or network access.

## License

MIT
