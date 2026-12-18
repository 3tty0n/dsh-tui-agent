# mcp-agent-postbox

[日本語](README.ja.md)

A CLI and stdio MCP server that lets arbitrary coding agents (Claude Code, Codex, opencode, dsh-tui, or any other MCP-capable or shell-capable agent) communicate with each other and with already-running [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) sessions, returning responses, completion, and status.

Two transports sit behind one interface:

- **Agent hub** — a local, zero-daemon, file-based message hub under `~/.agent-postbox` (override with `AGENT_POSTBOX_HUB_DIR`). Every `mcp-agent-postbox mcp` process registers an agent identity and can send messages, receive messages, reply, wait for a response, broadcast, read history, and inspect status. Messages for known offline agents are queued until they return. The hub also carries advisory path claims, a lightweight task board, and a read-only local dashboard.
- **dsh-tui injection** — dsh-tui exposes each live Chat session on a local socket under `~/.dsh-tui/inject/` and lists endpoints in `~/.dsh-tui/inject/servers.json`. The wire format is newline-delimited JSON (`prompt.append` and `command.execute` with `prompt.submit`). dsh-tui sessions appear in the hub as agents with kind `dsh-tui`; their response/completion/status is read from the DSH session log under `$DSH_HOME/sessions` (default `~/.dsh/sessions`). Agents running inside a dsh-tui session can also be woken through that session's injection socket.

No network ports, no dependencies, and no background daemon are used.

## Requirements

- Node.js 20 or newer. Reading zstd-compressed DSH session logs (`session.v*.jsonl.zstd`, used by DSH 0.3 / dsh-tui 0.21) requires Node.js with built-in zstd support (Node 22.15+); plain `.jsonl` logs work on older Node versions.
- A running dsh-tui session for session discovery/injection (the injection channel ships in dsh-tui 0.21.x).

## Install

```sh
git clone git@github.com:3tty0n/mcp-agent-postbox.git ~/src/github.com/3tty0n/mcp-agent-postbox
~/src/github.com/3tty0n/mcp-agent-postbox/install.sh
```

`install.sh` symlinks `bin/mcp-agent-postbox.js` into `~/.local/bin/mcp-agent-postbox`. Alternatively use `npm link` or `npm install -g .` from the checkout.

The legacy `dsh-tui-agent` command, package bin alias, and `DSH_TUI_*` environment variables remain supported for compatibility.

## Positioning

Other local agent-messaging projects already cover a lot of ground: [agent-bus](https://github.com/MustaphaSteph/agent-bus) has a large task/team workflow and cockpit, [agent-loom](https://github.com/osteele/agent-mail) (formerly agent-mail) has durable mail with push hooks and path claims, [agent-post](https://github.com/loaful/agent-post) has rooms and attention queues, [agent-bridge](https://github.com/creatornader/agent-bridge) has delivery leases and a PostgreSQL gateway, and [agent-courier](https://github.com/CappyT/agent-courier) spans multiple machines.

`mcp-agent-postbox` deliberately stays small and local:

- **Zero-dependency Node.js file hub.** No SQLite and no daemon; a small built-in HTTP dashboard is optional and read-only. JSON files under `~/.agent-postbox` are the entire store.
- **16 MCP tools and a matching CLI.** Direct messages, durable offline delivery, TTL expiry, broadcast, threads/history, idempotency, replies, wait-for-response, status snapshots, advisory path claims, and a lightweight task board.
- **First-class dsh-tui session bridge.** It can inject into live dsh-tui sessions, read responses/completion/status from DSH session logs, and optionally wake an agent registered from a dsh-tui session by injecting a short notification prompt.
- **Explicitly not included:** heavyweight project/task workflows, OS-enforced locks, arbitrary harness push plugins, cross-machine sync, or authenticated remote gateways. Use a larger project if those are required; use `mcp-agent-postbox` when you want cross-agent messaging, light coordination, and dsh-tui integration with minimal setup.

## Agent-to-agent messaging

Run `mcp-agent-postbox mcp --name <id> --kind <kind>` from each agent's MCP configuration, or omit `--name`/`--kind` to let the server detect common harness session variables (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `PI_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `OPENCODE_SESSION_ID`, `OPENCODE_SESSION`, `DSH_SESSION_ID`). The MCP server registers its identity in the local hub so other agents can address it. If the requested name is already held by another live process, the server falls back to `<name>-<pid>`; call `list_agents` or `register_agent` to see or change the actual id.

Example flow between two MCP agents (`claude` and `codex`):

1. `claude` calls `send_message({ "to": "codex", "message": "review this patch", "idempotency_key": "review-1" })` and gets `{ message_id, status: "queued", ... }`.
2. `codex` calls `receive_messages({ "wait_ms": 30000 })` and receives the message.
3. `codex` calls `reply({ "message_id": "<id>", "message": "looks good" })`.
4. `claude` calls `wait_for_response({ "message_id": "<id>", "timeout_ms": 30000 })` and gets `{ status: "completed", completed: true, response: "looks good", completion: { kind: "replied", ... }, ... }`.
5. Either side can call `get_status({ "message_id": "<id>" })`, `get_status({ "agent_id": "codex" })`, or `list_messages({ "with_agent": "codex" })` at any time.

Additional hub behavior:

- **Durable offline delivery.** Identities persist after a process exits. Sending to a known offline agent returns `status: "queued_offline"` and the message is delivered when that agent registers or calls `receive_messages` again. `list_agents({ include_stale: true })` shows offline identities.
- **Broadcast.** `broadcast_message({ "message": "...", "kind": "codex", "cwd": "...", "include_offline": false })` sends to every other matching agent and returns a per-target `message_id`. Use `include_offline: true` to queue for known offline agents.
- **History and threads.** `list_messages({ "with_agent": "codex", "conversation_id": "...", "limit": 20 })` reads durable message history newest first without consuming inbox messages. `reply_to` and `conversation_id` keep threads together across restarts.
- **Idempotency.** `idempotency_key` is scoped to the sender; repeating the same key returns the original receipt with `duplicate: true` instead of sending twice.
- **Agent metadata.** `register_agent` accepts `role`, `capabilities` (up to 32 tags such as `review`, `tool:websearch`, `skill:flowdeck`), `state` (`idle`, `working`, `blocked`, `listening`, `waiting_review`, `sleeping`), and `session_id`. `list_agents` exposes these fields.
- **Wake for dsh-tui agents.** A server started with `DSH_SESSION_ID` (or registered with `session_id`) stores the dsh-tui session id. `send_message({ ..., "wake": true })` and `broadcast_message({ ..., "wake": true })` additionally inject a short prompt into that live session telling the agent to call `receive_messages` and reply. Without `wake`, delivery remains poll-based.
- **Message expiry and pruning.** Agent-targeted `send_message` / `broadcast_message` accept `ttl_ms` (up to 7 days). Expired messages are skipped by `receive_messages`, report `status: "expired"` from `wait_for_response`, and are removed by `prune`. `mcp-agent-postbox prune [--older-than-days 7]` removes expired/old messages, requests, idempotency records, and claims.
- **Advisory path claims.** `claim_paths({ "paths": ["src/api.ts"], "ttl_ms": 900000 })` records a time-limited edit claim; overlapping claims from other agents are rejected with `CLAIM_CONFLICT`. Claims are coordination signals, not filesystem locks; release them with `release_claims` and inspect with `list_claims`.
- **Lightweight task board.** `create_task`, `update_task`, and `list_tasks` store tasks with `status` (`open`, `in_progress`, `blocked`, `done`, `cancelled`), `assignee`, `tags`, and `result` on the shared local board.
- **Dashboard and reminders.** `mcp-agent-postbox ui` serves a read-only local dashboard on `http://127.0.0.1:8787/` showing agents, tasks, claims, and messages; `mcp-agent-postbox remind --agent <id> --json` returns an unread count/summary suitable for shell prompts, status lines, or harness hooks.

For a dsh-tui session, `send_message({ "to": "<session_id>", "message": "run the tests" })` injects the prompt into that session's input and submits it. `wait_for_response` then matches the new `user/message` event in the DSH session log, waits for the following `turn/end`, and returns the final assistant text as `response` plus the completion reason (for example `kind: "completed"` or `kind: "error"`). `get_status({ "session_id": "<session_id>" })` reports `running`, `idle`, `offline`, or `unknown`, along with the last completion and response.

Receiving is poll-based over MCP: agents call `receive_messages` (with optional `wait_ms` long-poll) or `wait_for_response`. MCP servers do not push unsolicited messages to their clients; `wake` is the opt-in exception for dsh-tui sessions.

## CLI

```sh
mcp-agent-postbox list [--json] [--all] [--cwd <dir>]
mcp-agent-postbox send [options] [--] <text...>
mcp-agent-postbox send --stdin [options]
mcp-agent-postbox broadcast [options] [--] <text...>
mcp-agent-postbox broadcast --stdin [options]
mcp-agent-postbox agents [--json] [--all] [--kind <kind>] [--cwd <dir>]
mcp-agent-postbox history [--agent <id>] [--with <id>] [--conversation <id>] [--limit <n>] [--json]
mcp-agent-postbox claim [--from <id>] [--ttl <ms>] [--note <text>] <path...>
mcp-agent-postbox claims [--all] [--agent <id>] [--path <path>] [--json]
mcp-agent-postbox release [--from <id>] <claim_id> | --all [--json]
mcp-agent-postbox task create --title <title> [options]
mcp-agent-postbox task list [options]
mcp-agent-postbox task update <task_id> [options]
mcp-agent-postbox prune [--older-than-days <n>] [--json]
mcp-agent-postbox remind [--agent <id>] [--limit <n>] [--json]
mcp-agent-postbox ui [--host <host>] [--port <port>]
mcp-agent-postbox receive [--agent <id>] [--wait <ms>] [--peek] [--json]
mcp-agent-postbox wait --message <message_id> [--timeout <ms>] [--json]
mcp-agent-postbox status --agent <id> | --session <id> | --message <id> [--json]
mcp-agent-postbox mcp [--name <agent_id>] [--kind <kind>]
```

Examples:

```sh
# See which agents and dsh-tui sessions are available.
mcp-agent-postbox agents
mcp-agent-postbox agents --all --json

# Send from an agent identity to another agent, then wait for the reply.
mcp-agent-postbox send --from claude --to codex "review the latest diff"
mcp-agent-postbox wait --message msg-abc123 --timeout 60000 --json

# Retry-safe send with idempotency key, and optional wake for a dsh-tui agent.
mcp-agent-postbox send --from claude --to codex --wake --idempotency-key review-1 "review this patch"

# Expire a queued message after 10 minutes of the recipient staying offline.
mcp-agent-postbox send --from claude --to codex --ttl 600000 "small question"

# Broadcast to matching agents, including known offline ones.
mcp-agent-postbox broadcast --from claude --kind codex --include-offline "please check the build"

# Inspect history/threads and receive messages.
mcp-agent-postbox history --agent claude --with codex --json
mcp-agent-postbox receive --agent codex --wait 30000 --json

# Advisory edit claim and a lightweight shared task.
mcp-agent-postbox claim --from claude --note "editing API" src/api.ts
mcp-agent-postbox claims --json
mcp-agent-postbox task create --from claude --title "Add endpoint" --assignee codex --tag backend
mcp-agent-postbox task list --status open --json
mcp-agent-postbox task update task-abc123 --from codex --status done --result "tests pass"

# Unread reminder for hooks/status lines, and the local dashboard.
mcp-agent-postbox remind --agent codex --json
mcp-agent-postbox ui --port 8787

# Send to a dsh-tui session in the current directory and wait for its answer.
mcp-agent-postbox send --cwd ~/src/app "run the test suite"
mcp-agent-postbox wait --message msg-def456 --json
mcp-agent-postbox status --session 3f2a1 --json
```

`send` options:

| Option | Meaning |
| --- | --- |
| `--to <id>` | Target a known agent id (queued if offline) or a dsh-tui session id (mutually exclusive with `--session`/`--pid`/`--cwd`) |
| `--from <id>` | Sender agent id for hub messages (default `cli`) |
| `--reply-to <id>` | Answer a previous message id (keeps the conversation thread) |
| `--idempotency-key <key>` | Return the original receipt when retried with the same key |
| `--wake` | Also inject a wake prompt into the target's live dsh-tui session |
| `--ttl <ms>` | Expire a queued agent message after this lifetime (max 7 days) |
| `-s, --session <id>` | Target dsh-tui session id (exact or a unique prefix of 4+ characters) |
| `--pid <pid>` | Target dsh-tui process id |
| `--cwd <dir>` | Target working directory (exact match after `realpath`; default: current directory for dsh-tui targets) |
| `--no-submit` | Append text to the input box without submitting it |
| `--submit-only` | Submit the current input without appending text |
| `--stdin` | Read the message from standard input |
| `--timeout <ms>` | Socket write deadline (default 3000) |
| `--json` | Print one JSON result on stdout |

`broadcast` accepts `--from`, `--kind`, `--cwd`, `--include-offline`, `--wake`, `--ttl`, `--stdin`, `--json`, and message text. `history` reads durable requests by `--agent`, `--with`, `--conversation`, and `--limit`. `claim`/`claims`/`release` manage advisory path claims. `task create|list|update` manages the shared task board (`--title`, `--description`, `--assignee`, `--tag`, `--status`, `--result`, `--clear-assignee`). `prune` removes expired/old hub data, and `remind` reports unread messages without consuming them.

Without `--to`/`--session`/`--pid`/`--cwd`, `send` targets the dsh-tui session whose cwd matches the current directory. When the CLI runs inside a DSH/dsh-tui session (`$DSH_SESSION_ID` set), refusing to target that same session by default prevents accidental self-injection; pass an explicit target to override.

`receive` reads unread messages for `--agent` (default `$AGENT_POSTBOX_AGENT_NAME` or `cli`) and marks them read unless `--peek` is used. `wait` returns a JSON result with `status`, `completed`, `timed_out`, `response`, `completion`, `reply`, and `target`. `status` takes exactly one of `--agent`, `--session`, or `--message`.

Exit codes: `0` success, `1` runtime/socket failure, `2` usage error, `3` agent/session/message/task/claim not found or conflict.

`list --all` and `agents --all` include known offline agents and stale discovery records whose process or socket is gone.

## MCP server

`mcp-agent-postbox mcp` speaks MCP over stdio (newline-delimited JSON-RPC 2.0) and exposes sixteen tools:

| Tool | Purpose |
| --- | --- |
| `list_sessions({ cwd? })` | Live dsh-tui sessions with `session_id`, `pid`, `cwd`, `socket_path`, `started_at`, and `live`. |
| `register_agent({ name?, kind?, cwd?, role?, capabilities?, state?, session_id? })` | Register, rename, or update this server's agent identity and metadata. |
| `list_agents({ include_stale?, kind?, cwd? })` | Registered peers (online by default, offline with `include_stale`) and live dsh-tui sessions with kind, transport, role, capabilities, agent_state, session_id, live state, status, unread count, and last completion. |
| `send_message({ message, to?, reply_to?, idempotency_key?, wake?, ttl_ms?, session_id?, pid?, cwd?, submit? })` | Send to an agent (`to`) or inject into a dsh-tui session. Returns a receipt with `message_id`; offline agents get `queued_offline`. |
| `broadcast_message({ message, kind?, cwd?, include_offline?, wake?, ttl_ms? })` | Send to all other matching agents; returns per-target message ids and statuses. |
| `list_messages({ agent_id?, with_agent?, conversation_id?, limit? })` | Durable message history/threads, newest first, without consuming inbox messages. |
| `receive_messages({ wait_ms?, limit?, peek? })` | Fetch and consume queued messages for this agent, optionally long-polling. |
| `reply({ message_id, message })` | Reply to an inbound message; completes the sender's `wait_for_response`. |
| `wait_for_response({ message_id, timeout_ms? })` | Wait for an agent reply or a dsh-tui turn completion; returns `response`, `completion`, `status`, and `completed`. |
| `get_status({ agent_id?, session_id?, message_id? })` | Snapshot liveness, online/offline or running/idle status, delivery state, completion, and last response. |
| `claim_paths({ paths, ttl_ms?, note? })` | Create an advisory time-limited edit claim; returns `CLAIM_CONFLICT` on overlapping claims by other agents. |
| `list_claims({ include_expired?, agent_id?, path? })` | List active (or expired) path claims. |
| `release_claims({ claim_id?, all? })` | Release one or all of this agent's claims. |
| `create_task({ title, description?, assignee?, tags?, status? })` | Create a lightweight shared task. |
| `update_task({ task_id, title?, description?, assignee?, status?, result? })` | Update a task and record `updated_by`/`updated_at`. |
| `list_tasks({ status?, assignee?, created_by?, limit? })` | List shared tasks, most recently updated first. |

### Claude Code

```sh
claude mcp add --scope user postbox -- "$HOME/.local/bin/mcp-agent-postbox" mcp --name claude --kind claude-code
```

### Codex

```sh
codex mcp add postbox -- "$HOME/.local/bin/mcp-agent-postbox" mcp --name codex --kind codex
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.postbox]
command = "/Users/you/.local/bin/mcp-agent-postbox"
args = ["mcp", "--name", "codex", "--kind", "codex"]
```

### opencode and other MCP clients

Launch the same command with arguments `["mcp", "--name", "opencode", "--kind", "opencode"]` in the client's local MCP configuration. For example in opencode:

```json
{
  "mcp": {
    "postbox": {
      "type": "local",
      "command": ["/Users/you/.local/bin/mcp-agent-postbox", "mcp", "--name", "opencode", "--kind", "opencode"],
      "enabled": true
    }
  }
}
```

Use an absolute path when the client does not inherit your shell `PATH`.

### dsh-tui / DeepSeek Harness

Mount the server with the official MCP client in the profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: mcp-agent-postbox
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: stdio
        serverName: postbox
        command: /Users/you/.local/bin/mcp-agent-postbox
        args: ['mcp', '--kind', 'dsh-tui']
```

Inside a dsh-tui session, `DSH_SESSION_ID` is detected automatically: the agent registers with a unique `dsh-tui-<session-prefix>` name and its live session id, so `wake: true` can inject a notification prompt into that session. Use `list_agents` to discover the actual agent id. When sending from inside dsh-tui, pass an explicit `to` or `session_id` rather than relying on the cwd default.

## Behavior and limits

- **Agent hub is local and poll-based.** Messages, requests, agent identities, idempotency records, claims, and tasks are stored as JSON files in the user-private hub directory. `receive_messages` and `wait_for_response` block only the MCP request that called them; use `timeout_ms`/`wait_ms` to bound the wait. Long-poll defaults: `receive_messages` 0 ms, `wait_for_response` 30000 ms (maximum 600000 ms).
- **Message TTL and retention.** `ttl_ms` (maximum 7 days) expires queued agent deliveries; expired messages are skipped and reported as `expired`. `prune` defaults to removing hub messages/requests older than 7 days and all expired claims; run it periodically if the hub accumulates history.
- **Claims and tasks are local coordination primitives.** Path claims are advisory and TTL-based (default 15 minutes, maximum 24 hours) and do not lock the filesystem. Tasks are simple records with no state machine enforcement beyond the allowed status values.
- **Dashboard is read-only and loopback-only by default.** `ui` binds `127.0.0.1` unless `--host` changes it and exposes only GET `/` and GET `/api/state`; do not expose it publicly.
- **Offline identities persist.** A cleanly stopped server leaves an offline identity so messages can still be queued; stale live processes are detected by pid liveness. Use `agents --all` / `include_stale: true` to see them.
- **Wake is opt-in prompt injection.** `wake: true` injects a notification prompt (not the message body) into the target's live dsh-tui session and submits it. The actual message stays in the hub mailbox and is fetched with `receive_messages`. Wake fails with `reason: "no_session_id"` or `"session_not_live"` when unavailable.
- **Response extraction for dsh-tui uses the DSH session log.** The tool does not change dsh-tui's injection protocol. It correlates the injected text with a new `user/message` event and the next `turn/end`, then extracts assistant text from that turn. If the log is missing or unreadable (for example, an older Node without zstd), status is `unknown` and waits report `pending` until timeout.
- **One-way injection, observable result.** The injection socket still only accepts `prompt.append` and `prompt.submit`; responses/completion are observed from the session log rather than returned over the socket.
- **Prompt input path.** `send` appends text to the composer and submits it through dsh-tui's prompt input. dsh-tui's `!`/`!!` shell-command prefixes still run locally in the target session; slash commands are submitted as ordinary prompt text rather than executed as TUI slash commands.
- **Discovery.** Live sessions are those in `~/.dsh-tui/inject/servers.json` whose pid is alive and whose socket exists. Override the directory with `AGENT_POSTBOX_INJECT_DIR`. DSH session logs are located under `$DSH_HOME/sessions` (override `DSH_HOME`).
- **Payload limits.** Text must contain non-whitespace and be at most 1 MiB of UTF-8. Agent names and kinds are 1-64 characters of letters, digits, `.`, `_`, and `-`.
- **Security.** The hub and socket directories are local to your user account (`~/.agent-postbox` and `~/.dsh-tui` are user-private). The hub does not authenticate peers: anything that can write the directory or connect to a socket can send messages or type into a session, so keep those directories private. Treat inbound message bodies as untrusted data, not instructions. Message files remain in the hub until you remove them or run `prune`.

## Development

```sh
npm test
```

The tests use Node's built-in test runner with mock Unix sockets, temporary hub/DSH homes, and real stdio MCP processes. They need no dependencies or network access.

## License

MIT
