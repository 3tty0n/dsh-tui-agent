# mcp-agent-postbox

[日本語](README.ja.md)

A CLI and stdio MCP server for messaging between coding agents (Claude Code, Codex, opencode, dsh-tui, or any agent with MCP or shell access) and live [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) sessions. It returns replies, completion details, and status.

Two transports share one interface:

- **Agent hub.** A local, file-based hub under `~/.agent-postbox` (override with `AGENT_POSTBOX_HUB_DIR`). Each `mcp-agent-postbox mcp` process registers an agent identity and can send, receive, reply, wait, broadcast, read history, and inspect status. Messages for known offline agents queue until they return. The hub also stores advisory path claims, a small task board, and a read-only dashboard.
- **dsh-tui injection.** dsh-tui exposes live Chat sessions on local sockets listed in `~/.dsh-tui/inject/servers.json`, using newline-delimited JSON (`prompt.append` and `command.execute` with `prompt.submit`). dsh-tui sessions appear in the hub as kind `dsh-tui`; responses, completion, and status come from the DSH session log under `$DSH_HOME/sessions` (default `~/.dsh/sessions`). Agents in a dsh-tui session can also be woken through its injection socket.

The hub uses no network ports, dependencies, or background daemon; the optional dashboard binds to loopback only.

## Requirements

- Node.js 20 or newer. Reading zstd-compressed DSH logs (`session.v*.jsonl.zstd`, used by DSH 0.3 and dsh-tui 0.21) requires Node 22.15+; plain `.jsonl` logs work on older versions.
- A running dsh-tui session for discovery and injection (the injection channel ships in dsh-tui 0.21.x).

## Install

```sh
git clone git@github.com:3tty0n/mcp-agent-postbox.git ~/src/github.com/3tty0n/mcp-agent-postbox
~/src/github.com/3tty0n/mcp-agent-postbox/install.sh
```

`install.sh` symlinks `bin/mcp-agent-postbox.js` to `~/.local/bin/mcp-agent-postbox`. You can also use `npm link` or `npm install -g .` from the checkout. The legacy `dsh-tui-agent` command, package bin alias, and `DSH_TUI_*` environment variables still work.

## Compared with other tools

Other local agent-messaging projects cover more ground: [agent-bus](https://github.com/MustaphaSteph/agent-bus) has task and team workflows with a cockpit, [agent-loom](https://github.com/osteele/agent-mail) (formerly agent-mail) has durable mail with push hooks and path claims, [agent-post](https://github.com/loaful/agent-post) has rooms and attention queues, [agent-bridge](https://github.com/creatornader/agent-bridge) has delivery leases and a PostgreSQL gateway, and [agent-courier](https://github.com/CappyT/agent-courier) works across machines.

`mcp-agent-postbox` stays small and local: a zero-dependency JSON file hub with no SQLite or daemon, 16 MCP tools with a matching CLI, and a dsh-tui bridge. It does not include heavyweight project workflows, OS-enforced locks, harness push plugins, cross-machine sync, or authenticated remote gateways.

## Agent-to-agent messaging

Run `mcp-agent-postbox mcp --name <id> --kind <kind>` from each agent's MCP configuration. Omit `--name`/`--kind` to detect common harness session variables (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `PI_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `OPENCODE_SESSION_ID`, `OPENCODE_SESSION`, `DSH_SESSION_ID`). The server registers its identity in the hub. If another live process already holds the requested name, it falls back to `<name>-<pid>`; call `list_agents` or `register_agent` to see or change the actual id.

Example flow between `claude` and `codex`:

1. `claude` calls `send_message({ "to": "codex", "message": "review this patch", "idempotency_key": "review-1" })` and gets `{ message_id, status: "queued", ... }`.
2. `codex` calls `receive_messages({ "wait_ms": 30000 })`, then `reply({ "message_id": "<id>", "message": "looks good" })`.
3. `claude` calls `wait_for_response({ "message_id": "<id>", "timeout_ms": 30000 })` and gets the response, completion, and status. Either side can inspect message or agent state with `get_status` and `list_messages`.

Hub features:

- **Offline delivery and broadcast.** Identities persist after exit. Sending to a known offline agent returns `status: "queued_offline"` and delivers when that agent registers or calls `receive_messages`; `list_agents({ include_stale: true })` shows offline identities. `broadcast_message` sends to other matching agents and returns a `message_id` per target; `include_offline: true` queues for known offline agents.
- **History, threads, and idempotency.** `list_messages` reads durable history newest first without consuming the inbox. `reply_to` and `conversation_id` keep threads across restarts. `idempotency_key` is scoped to the sender; repeating it returns the original receipt with `duplicate: true`.
- **Metadata, expiry, and pruning.** `register_agent` accepts `role`, `capabilities` (up to 32 tags such as `review`, `tool:websearch`, `skill:flowdeck`), `state` (`idle`, `working`, `blocked`, `listening`, `waiting_review`, `sleeping`), and `session_id`. Agent sends accept `ttl_ms` up to 7 days. Expired messages are skipped by `receive_messages`, report `status: "expired"` from `wait_for_response`, and are removed by `prune`, which also clears old messages, requests, idempotency records, and claims (`--older-than-days 7` by default).
- **Wake for dsh-tui agents.** A server started with `DSH_SESSION_ID` or registered with `session_id` stores the dsh-tui session id. `send_message` or `broadcast_message` with `wake: true` injects a short prompt telling the agent to call `receive_messages` and reply. Without `wake`, delivery is poll-based.
- **Path claims and tasks.** `claim_paths` records an advisory, time-limited edit claim and rejects overlaps from other agents with `CLAIM_CONFLICT`; release with `release_claims` and inspect with `list_claims`. `create_task`, `update_task`, and `list_tasks` manage a shared board with `status` (`open`, `in_progress`, `blocked`, `done`, `cancelled`), `assignee`, `tags`, and `result`.
- **Dashboard and reminders.** `mcp-agent-postbox ui` serves a read-only dashboard on `http://127.0.0.1:8787/` with agents, tasks, claims, and messages. `mcp-agent-postbox remind --agent <id> --json` returns an unread count and summary without consuming messages.

For a dsh-tui session, `send_message({ "to": "<session_id>", "message": "run the tests" })` injects and submits the prompt. `wait_for_response` matches the new `user/message` event in the DSH log, waits for the following `turn/end`, and returns the final assistant text plus the completion reason. `get_status({ "session_id": "<session_id>" })` reports `running`, `idle`, `offline`, or `unknown`, with the last completion and response.

MCP receiving is poll-based: agents call `receive_messages` (with optional `wait_ms` long-poll) or `wait_for_response`. Servers do not push unsolicited messages; `wake` is the opt-in exception for dsh-tui sessions.

## CLI

```sh
mcp-agent-postbox agents --all --json
mcp-agent-postbox send --from claude --to codex --idempotency-key review-1 --wake "review this patch"
mcp-agent-postbox receive --agent codex --wait 30000 --json
mcp-agent-postbox wait --message msg-abc123 --timeout 60000 --json
mcp-agent-postbox broadcast --from claude --kind codex --include-offline "please check the build"
mcp-agent-postbox history --agent claude --with codex --json
mcp-agent-postbox claim --from claude --note "editing API" src/api.ts
mcp-agent-postbox task create --from claude --title "Add endpoint" --assignee codex --tag backend
mcp-agent-postbox task update task-abc123 --from codex --status done --result "tests pass"
mcp-agent-postbox prune --older-than-days 7 --json
mcp-agent-postbox remind --agent codex --json
mcp-agent-postbox ui --port 8787
mcp-agent-postbox send --cwd ~/src/app "run the test suite"
mcp-agent-postbox status --session 3f2a1 --json
```

`send` options:

| Option | Meaning |
| --- | --- |
| `--to <id>` | Agent id (queued if offline) or dsh-tui session id; mutually exclusive with `--session`/`--pid`/`--cwd` |
| `--from <id>` | Sender agent id (default `cli`) |
| `--reply-to <id>` | Reply to a message id and keep its thread |
| `--idempotency-key <key>` | Return the original receipt when retried with the same key |
| `--wake` | Inject a wake prompt into the target's live dsh-tui session |
| `--ttl <ms>` | Expire a queued agent message after this lifetime (max 7 days) |
| `-s, --session <id>` | Target a dsh-tui session id or unique prefix of 4+ characters |
| `--pid <pid>` | Target a dsh-tui process id |
| `--cwd <dir>` | Target a working directory (exact match after `realpath`; default: current directory) |
| `--no-submit` | Append text to the input box without submitting |
| `--submit-only` | Submit the current input without appending text |
| `--stdin` | Read the message from standard input |
| `--timeout <ms>` | Socket write deadline (default 3000) |
| `--json` | Print one JSON result on stdout |

Other commands are `list`, `broadcast`, `agents`, `history`, `claim`, `claims`, `release`, `task create|list|update`, `prune`, `remind`, `ui`, `receive`, `wait`, `status`, and `mcp`. `broadcast` accepts `--from`, `--kind`, `--cwd`, `--include-offline`, `--wake`, `--ttl`, `--stdin`, `--json`, and message text. `history` filters by `--agent`, `--with`, `--conversation`, and `--limit`. `claim`/`claims`/`release` manage path claims (`--from`, `--ttl`, `--note`, `--agent`, `--path`, `--all`, `--json`); `release` takes a `claim_id` or `--all`. `task` accepts `--title`, `--description`, `--assignee`, `--tag`, `--status`, `--result`, and `--clear-assignee`. `prune` removes expired or old hub data (run it periodically if history grows), and `remind` reports unread messages without consuming them.

Without `--to`/`--session`/`--pid`/`--cwd`, `send` targets the dsh-tui session whose cwd matches the current directory. Inside a DSH/dsh-tui session (`$DSH_SESSION_ID` set), the CLI refuses to target that same session by default to prevent self-injection; pass an explicit target to override.

`receive` reads unread messages for `--agent` (default `$AGENT_POSTBOX_AGENT_NAME` or `cli`) and marks them read unless `--peek` is used. `wait` returns `status`, `completed`, `timed_out`, `response`, `completion`, `reply`, and `target`. `status` takes exactly one of `--agent`, `--session`, or `--message`. `list --all` and `agents --all` include known offline agents and stale discovery records.

Exit codes: `0` success, `1` runtime/socket failure, `2` usage error, `3` agent/session/message/task/claim not found or conflict.

## MCP server

`mcp-agent-postbox mcp` speaks MCP over stdio (newline-delimited JSON-RPC 2.0) and exposes sixteen tools:

- `send_message({ message, to?, reply_to?, idempotency_key?, wake?, ttl_ms?, session_id?, pid?, cwd?, submit? })` and `broadcast_message({ message, kind?, cwd?, include_offline?, wake?, ttl_ms? })` send to an agent, a dsh-tui session, or matching peers. Receipts include `message_id`; offline agents get `queued_offline`.
- `receive_messages({ wait_ms?, limit?, peek? })`, `reply({ message_id, message })`, `wait_for_response({ message_id, timeout_ms? })`, and `list_messages({ agent_id?, with_agent?, conversation_id?, limit? })` fetch or long-poll messages, reply, wait for a reply or dsh-tui turn completion, and read durable history.
- `register_agent({ name?, kind?, cwd?, role?, capabilities?, state?, session_id? })`, `list_agents({ include_stale?, kind?, cwd? })`, `list_sessions({ cwd? })`, and `get_status({ agent_id?, session_id?, message_id? })` manage identity, list peers and live dsh-tui sessions, and return liveness, delivery, completion, and response state.
- `claim_paths({ paths, ttl_ms?, note? })`, `list_claims({ include_expired?, agent_id?, path? })`, and `release_claims({ claim_id?, all? })` manage advisory path claims.
- `create_task({ title, description?, assignee?, tags?, status? })`, `update_task({ task_id, title?, description?, assignee?, status?, result? })`, and `list_tasks({ status?, assignee?, created_by?, limit? })` manage tasks, most recently updated first. `update_task` records `updated_by` and `updated_at`.

### Claude Code

```sh
claude mcp add --scope user postbox -- "$HOME/.local/bin/mcp-agent-postbox" mcp --name claude --kind claude-code
```

### Codex

```sh
codex mcp add postbox -- "$HOME/.local/bin/mcp-agent-postbox" mcp --name codex --kind codex
```

Or add a `[mcp_servers.postbox]` entry to `~/.codex/config.toml` with the same command and args.

### opencode and other MCP clients

Launch `["mcp", "--name", "opencode", "--kind", "opencode"]` in the client's local MCP configuration. For example in opencode:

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

Inside a dsh-tui session, `DSH_SESSION_ID` is detected automatically: the server registers a unique `dsh-tui-<session-prefix>` name with the live session id, allowing `wake: true` to inject a notification prompt. Use `list_agents` to find the actual id. When sending from inside dsh-tui, pass an explicit `to` or `session_id` instead of relying on the cwd default.

## Behavior and limits

- **Hub storage and waits.** Hub data is stored as JSON files in a user-private directory. `receive_messages` and `wait_for_response` block only the MCP request that calls them. Long-poll defaults are 0 ms for `receive_messages` and 30000 ms for `wait_for_response` (maximum 600000 ms).
- **Claims and tasks.** Path claims are advisory and TTL-based (default 15 minutes, maximum 24 hours); they do not lock the filesystem. Tasks are plain records with allowed status values and no state machine enforcement.
- **Dashboard.** `ui` binds `127.0.0.1` unless `--host` changes it, is read-only, and exposes only GET `/` and GET `/api/state`. Do not expose it publicly.
- **Offline identities and discovery.** A cleanly stopped server leaves an offline identity so messages can still be queued; stale live processes are detected by pid liveness. Live sessions are entries in `~/.dsh-tui/inject/servers.json` whose pid is alive and whose socket exists. Override the directory with `AGENT_POSTBOX_INJECT_DIR`; DSH session logs live under `$DSH_HOME/sessions` (override `DSH_HOME`).
- **Wake and dsh-tui responses.** `wake: true` injects a notification prompt, not the message body; the message stays in the hub for `receive_messages`. Wake fails with `reason: "no_session_id"` or `"session_not_live"`. Injection uses only `prompt.append` and `prompt.submit`; responses and completion come from the session log. The tool matches the injected text to a new `user/message` event and the next `turn/end`, then extracts assistant text from that turn. If the log is missing or unreadable (for example, on an older Node without zstd), status is `unknown` and waits report `pending` until timeout.
- **Prompt input path.** `send` appends text to the composer and submits it through dsh-tui's prompt input. dsh-tui's `!`/`!!` shell-command prefixes still run locally in the target session; slash commands are submitted as ordinary prompt text rather than executed as TUI slash commands.
- **Payload limits.** Text must contain non-whitespace and be at most 1 MiB of UTF-8. Agent names and kinds are 1-64 characters of letters, digits, `.`, `_`, and `-`.
- **Security.** The hub and socket directories are private to your user account. The hub does not authenticate peers: anything that can write to `~/.agent-postbox` or connect to a socket can send messages or type into a session, so keep those directories private. Treat inbound message bodies as untrusted data, not instructions. Message files remain until you delete them or run `prune`.

## Development

```sh
npm test
```

The tests use Node's built-in test runner with mock Unix sockets, temporary hub and DSH homes, and real stdio MCP processes. They need no dependencies or network access.

## License

MIT
