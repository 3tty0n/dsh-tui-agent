# mcp-agent-postbox

[English](README.md)

任意のコーディングエージェント（Claude Code、Codex、opencode、dsh-tui、その他 MCP 対応またはシェル対応のエージェント）同士、および起動中の [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) セッションと通信するための CLI と stdio MCP サーバーです。メッセージングに加えて、応答・完了・状態を返せます。

2 つのトランスポートを同じインターフェースの裏に置いています。

- **エージェントハブ** — `~/.agent-postbox`（`AGENT_POSTBOX_HUB_DIR` で上書き可）に置く、デーモン不要・依存なしのローカルファイルベースのメッセージハブです。各 `mcp-agent-postbox mcp` プロセスがエージェント ID を登録し、送信・受信・返信・応答待ち・ブロードキャスト・履歴閲覧・状態取得ができます。既知のオフラインエージェント宛てのメッセージは、相手が戻るまでキューに残ります。ハブには助言的パスクレーム、軽量タスクボード、読み取り専用のローカルダッシュボードも含まれます。
- **dsh-tui インジェクション** — dsh-tui は起動中の Chat セッションごとに `~/.dsh-tui/inject/` 配下のローカルソケット（Windows では名前付きパイプ）を開き、`~/.dsh-tui/inject/servers.json` に一覧を書き出します。プロトコルは改行区切りの JSON で、`prompt.append` と `command.execute`（`prompt.submit`）だけを受け付けます。dsh-tui セッションは kind が `dsh-tui` のエージェントとしてハブに表示され、応答・完了・状態は `$DSH_HOME/sessions`（既定 `~/.dsh/sessions`）配下の DSH セッションログから読み取ります。dsh-tui セッション内で動くエージェントには、その injection socket 経由でウェイク通知も送れます。

ネットワークポート、依存パッケージ、常駐デーモンは使いません。

## 必要なもの

- Node.js 20 以上。zstd 圧縮された DSH セッションログ（DSH 0.3 / dsh-tui 0.21 の `session.v*.jsonl.zstd`）を読むには Node.js の組み込み zstd 対応（Node 22.15 以上）が必要です。圧縮されていない `.jsonl` なら古い Node でも読めます。
- セッションの探索・インジェクションを使う場合は起動中の dsh-tui セッション（injection channel は dsh-tui 0.21.x に含まれます）。

## インストール

```sh
git clone git@github.com:3tty0n/mcp-agent-postbox.git ~/src/github.com/3tty0n/mcp-agent-postbox
~/src/github.com/3tty0n/mcp-agent-postbox/install.sh
```

`install.sh` は `bin/mcp-agent-postbox.js` を `~/.local/bin/mcp-agent-postbox` にシンボリックリンクします。チェックアウト先で `npm link` や `npm install -g .` を使っても構いません。

旧名の `dsh-tui-agent` コマンド・package bin エイリアス・`DSH_TUI_*` 環境変数は互換のため引き続き使えます。

## ポジショニング

ローカルエージェント間メッセージングには既に多くの実装があります。[agent-bus](https://github.com/MustaphaSteph/agent-bus) は大規模なタスク/チーム管理と UI を備え、[agent-loom](https://github.com/osteele/agent-mail)（旧 agent-mail）は push フックとパスクレーム付きの永続メール、[agent-post](https://github.com/loaful/agent-post) はルームと未読キュー、[agent-bridge](https://github.com/creatornader/agent-bridge) は配信リースと PostgreSQL ゲートウェイ、[agent-courier](https://github.com/CappyT/agent-courier) はマシン間通信を提供します。

`mcp-agent-postbox` は意図的に小さくローカルに留めています。

- **依存ゼロの Node.js ファイルハブ。** SQLite もデーモンもありません。内蔵 HTTP ダッシュボードは任意で読み取り専用です。`~/.agent-postbox` 配下の JSON ファイルだけがストアです。
- **MCP 16 ツールと対応 CLI。** ダイレクトメッセージ、オフラインへの永続配信、TTL 期限切れ、ブロードキャスト、スレッド/履歴、冪等性、返信、応答待ち、状態取得、助言的パスクレーム、軽量タスクボード。
- **dsh-tui セッション連携を一級機能として提供。** 起動中の dsh-tui セッションへの注入、DSH セッションログからの応答/完了/状態の取得、dsh-tui セッション内で登録されたエージェントへのウェイク通知を短いプロンプト注入で行えます。
- **意図的に含めないもの:** 重量級のプロジェクト/タスクワークフロー、OS による強制ロック、各ハーネス向け push プラグイン、マシン間同期、認証付きリモートゲートウェイ。これらが必要なら大型プロジェクトを、最小構成でエージェント間通信・軽い協調・dsh-tui 連携が欲しいなら `mcp-agent-postbox` を使ってください。

## エージェント同士の通信

各エージェントの MCP 設定から `mcp-agent-postbox mcp --name <id> --kind <kind>` を起動します。`--name`/`--kind` を省略すると、一般的なハーネスのセッション環境変数（`CLAUDE_CODE_SESSION_ID`、`CODEX_THREAD_ID`、`PI_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID`、`OPENCODE_SESSION_ID`、`OPENCODE_SESSION`、`DSH_SESSION_ID`）から自動検出します。MCP サーバーは自分の ID をローカルハブに登録し、ほかのエージェントからその ID で宛先にできます。指定した名前が別の生存プロセスに使われている場合は `<name>-<pid>` にフォールバックします。実際の ID は `list_agents` で確認するか、`register_agent` で変更してください。

MCP エージェント同士（`claude` と `codex`）の流れ:

1. `claude` が `send_message({ "to": "codex", "message": "review this patch", "idempotency_key": "review-1" })` を呼び、`{ message_id, status: "queued", ... }` を受け取る。
2. `codex` が `receive_messages({ "wait_ms": 30000 })` でメッセージを受け取る。
3. `codex` が `reply({ "message_id": "<id>", "message": "looks good" })` で返信する。
4. `claude` が `wait_for_response({ "message_id": "<id>", "timeout_ms": 30000 })` を呼び、`{ status: "completed", completed: true, response: "looks good", completion: { kind: "replied", ... }, ... }` を受け取る。
5. どちらの側も `get_status({ "message_id": "<id>" })`、`get_status({ "agent_id": "codex" })`、`list_messages({ "with_agent": "codex" })` で待たずに状態や履歴を確認できる。

ハブの追加挙動:

- **オフラインへの永続配信。** エージェント ID はプロセス終了後も残ります。既知のオフラインエージェントへ送ると `status: "queued_offline"` を返し、相手が再登録または `receive_messages` を呼ぶと配信されます。オフライン ID は `list_agents({ include_stale: true })` で確認できます。
- **ブロードキャスト。** `broadcast_message({ "message": "...", "kind": "codex", "cwd": "...", "include_offline": false })` は一致する他エージェント全員に送り、宛先ごとの `message_id` を返します。既知のオフラインエージェントにも積むには `include_offline: true` を使います。
- **履歴とスレッド。** `list_messages({ "with_agent": "codex", "conversation_id": "...", "limit": 20 })` は受信箱を消費せずに永続履歴を新しい順で読み出します。`reply_to` と `conversation_id` でスレッドを再起動後も維持します。
- **冪等性。** `idempotency_key` は送信元ごとにスコープされ、同じキーで再試行すると再送せず元の受領結果を `duplicate: true` 付きで返します。
- **エージェントメタデータ。** `register_agent` は `role`、`capabilities`（`review`、`tool:websearch`、`skill:flowdeck` など最大 32 タグ）、`state`（`idle`、`working`、`blocked`、`listening`、`waiting_review`、`sleeping`）、`session_id` を受け付けます。`list_agents` に反映されます。
- **dsh-tui エージェントへのウェイク。** `DSH_SESSION_ID` 付きで起動した（または `session_id` を登録した）サーバーは dsh-tui セッション ID を保持します。`send_message({ ..., "wake": true })` と `broadcast_message({ ..., "wake": true })` は、その生存セッションに「`receive_messages` を呼んで返信してください」という短いプロンプトも注入します。`wake` なしの受信はポーリング方式のままです。
- **メッセージ期限と prune。** エージェント宛ての `send_message` / `broadcast_message` は `ttl_ms`（最大 7 日）を受け付けます。期限切れメッセージは `receive_messages` でスキップされ、`wait_for_response` は `status: "expired"` を返し、`prune` で削除されます。`mcp-agent-postbox prune [--older-than-days 7]` は期限切れ/古いメッセージ、リクエスト、冪等レコード、クレームを削除します。
- **助言的パスクレーム。** `claim_paths({ "paths": ["src/api.ts"], "ttl_ms": 900000 })` は期限付きの編集クレームを記録します。他エージェントのクレームとパスが同一または親子関係なら `CLAIM_CONFLICT` で拒否されます。ファイルシステムロックではなく協調シグナルです。`release_claims` で解放し、`list_claims` で確認します。
- **軽量タスクボード。** `create_task`、`update_task`、`list_tasks` は `status`（`open`、`in_progress`、`blocked`、`done`、`cancelled`）、`assignee`、`tags`、`result` を持つタスクを共有ローカルボードに保存します。
- **ダッシュボードとリマインダー。** `mcp-agent-postbox ui` は `http://127.0.0.1:8787/` で読み取り専用のローカルダッシュボード（エージェント、タスク、クレーム、メッセージ）を配信します。`mcp-agent-postbox remind --agent <id> --json` はシェルプロンプト・ステータスライン・ハーネスフック向けの未読数/概要を返します。

dsh-tui セッションに対しては、`send_message({ "to": "<session_id>", "message": "run the tests" })` で対象セッションの入力欄にプロンプトを追加して送信します。`wait_for_response` は DSH セッションログ内で新しい `user/message` イベントを照合し、後続の `turn/end` を待って、最後の assistant テキストを `response`、終了理由を `completion`（`kind: "completed"` や `kind: "error"` など）として返します。`get_status({ "session_id": "<session_id>" })` は `running` / `idle` / `offline` / `unknown` と直近の完了・応答を返します。

MCP での受信はポーリング方式です。エージェントは `receive_messages`（任意で `wait_ms` のロングポーリング）または `wait_for_response` を呼びます。MCP サーバーからクライアントへ自発的にメッセージをプッシュすることはありません。`wake` は dsh-tui セッション向けのオプトイン例外です。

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

例:

```sh
# 利用可能なエージェントと dsh-tui セッションを確認する。
mcp-agent-postbox agents
mcp-agent-postbox agents --all --json

# エージェント ID を指定して別エージェントに送り、返信を待つ。
mcp-agent-postbox send --from claude --to codex "review the latest diff"
mcp-agent-postbox wait --message msg-abc123 --timeout 60000 --json

# 冪等キー付き送信と、dsh-tui エージェントへのウェイク。
mcp-agent-postbox send --from claude --to codex --wake --idempotency-key review-1 "review this patch"

# 相手がオフラインのまま 10 分経過したら期限切れにする。
mcp-agent-postbox send --from claude --to codex --ttl 600000 "small question"

# 一致するエージェントへブロードキャスト（既知のオフラインも含む）。
mcp-agent-postbox broadcast --from claude --kind codex --include-offline "please check the build"

# 履歴/スレッドを確認し、メッセージを受信する。
mcp-agent-postbox history --agent claude --with codex --json
mcp-agent-postbox receive --agent codex --wait 30000 --json

# 助言的編集クレームと軽量共有タスク。
mcp-agent-postbox claim --from claude --note "editing API" src/api.ts
mcp-agent-postbox claims --json
mcp-agent-postbox task create --from claude --title "Add endpoint" --assignee codex --tag backend
mcp-agent-postbox task list --status open --json
mcp-agent-postbox task update task-abc123 --from codex --status done --result "tests pass"

# フック/ステータスライン用の未読リマインダーとローカルダッシュボード。
mcp-agent-postbox remind --agent codex --json
mcp-agent-postbox ui --port 8787

# カレントディレクトリの dsh-tui セッションに送り、応答を待つ。
mcp-agent-postbox send --cwd ~/src/app "run the test suite"
mcp-agent-postbox wait --message msg-def456 --json
mcp-agent-postbox status --session 3f2a1 --json
```

`send` のオプション:

| オプション | 意味 |
| --- | --- |
| `--to <id>` | 既知のエージェント ID（オフラインならキュー）または dsh-tui セッション ID を宛先にする（`--session`/`--pid`/`--cwd` とは排他） |
| `--from <id>` | ハブメッセージの送信元エージェント ID（既定 `cli`） |
| `--reply-to <id>` | 既存メッセージへの返信（会話スレッドを維持） |
| `--idempotency-key <key>` | 同じキーで再試行したとき元の受領結果を返す |
| `--wake` | 対象の生存 dsh-tui セッションにもウェイクプロンプトを注入する |
| `--ttl <ms>` | キューされたエージェント宛てメッセージをこの時間で期限切れにする（最大 7 日） |
| `-s, --session <id>` | 対象 dsh-tui セッション ID（完全一致または 4 文字以上の一意な前方一致） |
| `--pid <pid>` | 対象 dsh-tui プロセスの pid |
| `--cwd <dir>` | 対象の作業ディレクトリ（`realpath` 後の完全一致。dsh-tui 宛てで省略時はカレントディレクトリ） |
| `--no-submit` | テキストを入力欄に追加するだけで送信しない |
| `--submit-only` | テキストを追加せず、現在の入力欄を送信する |
| `--stdin` | 標準入力からメッセージを読む |
| `--timeout <ms>` | ソケット書き込みのタイムアウト（既定 3000） |
| `--json` | JSON の結果を 1 行で標準出力に出す |

`broadcast` は `--from`、`--kind`、`--cwd`、`--include-offline`、`--wake`、`--ttl`、`--stdin`、`--json` とメッセージ本文を受け付けます。`history` は `--agent`、`--with`、`--conversation`、`--limit` で永続リクエストを読み出します。`claim`/`claims`/`release` は助言的パスクレーム、`task create|list|update` は共有タスクボード（`--title`、`--description`、`--assignee`、`--tag`、`--status`、`--result`、`--clear-assignee`）、`prune` は期限切れ/古いハブデータの削除、`remind` は消費せずに未読数を返します。

`--to`/`--session`/`--pid`/`--cwd` をすべて省略すると、カレントディレクトリと cwd が一致する dsh-tui セッションが対象になります。CLI が DSH/dsh-tui セッション内（`$DSH_SESSION_ID` あり）で動いている場合、自分自身のセッションへ誤って注入しないよう、そのセッションを暗黙の宛先にすることを拒否します。明示的に宛先を指定してください。

`receive` は `--agent`（既定 `$AGENT_POSTBOX_AGENT_NAME` または `cli`）の未読メッセージを読み、`--peek` でなければ既読にします。`wait` は `status`、`completed`、`timed_out`、`response`、`completion`、`reply`、`target` を含む JSON を返します。`status` は `--agent` / `--session` / `--message` のどれか 1 つだけを指定します。

終了コード: `0` 成功、`1` 実行時・ソケットエラー、`2` 引数エラー、`3` エージェント・セッション・メッセージ・タスク・クレームが見つからない、または競合・一意に決まらない。

`list --all` と `agents --all` は既知のオフラインエージェントと、プロセスやソケットが消えた古い discovery レコードも表示します。

## MCP サーバー

`mcp-agent-postbox mcp` は stdio 上で MCP（改行区切りの JSON-RPC 2.0）を話し、16 個のツールを公開します。

| ツール | 役割 |
| --- | --- |
| `list_sessions({ cwd? })` | 起動中の dsh-tui セッションの `session_id`、`pid`、`cwd`、`socket_path`、`started_at`、`live` を返す。 |
| `register_agent({ name?, kind?, cwd?, role?, capabilities?, state?, session_id? })` | このサーバーのエージェント ID とメタデータを登録・リネーム・更新する。 |
| `list_agents({ include_stale?, kind?, cwd? })` | 登録済みエージェント（既定はオンライン、`include_stale` でオフラインも）と起動中の dsh-tui セッションを、kind・transport・role・capabilities・agent_state・session_id・live・status・未読数・直近の完了とともに返す。 |
| `send_message({ message, to?, reply_to?, idempotency_key?, wake?, ttl_ms?, session_id?, pid?, cwd?, submit? })` | エージェント（`to`）へ送るか、dsh-tui セッションへ注入する。`message_id` を含む受領結果を返し、オフライン宛ては `queued_offline` になる。 |
| `broadcast_message({ message, kind?, cwd?, include_offline?, wake?, ttl_ms? })` | 一致する他のエージェント全員へ送り、宛先ごとの message id と状態を返す。 |
| `list_messages({ agent_id?, with_agent?, conversation_id?, limit? })` | 受信箱を消費せずに永続メッセージ履歴/スレッドを新しい順で返す。 |
| `receive_messages({ wait_ms?, limit?, peek? })` | このエージェント宛ての未読メッセージを取得・消費する。`wait_ms` でロングポーリング可能。 |
| `reply({ message_id, message })` | 受信メッセージに返信する。送信側の `wait_for_response` が完了する。 |
| `wait_for_response({ message_id, timeout_ms? })` | エージェントの返信、または dsh-tui のターン完了を待ち、`response`・`completion`・`status`・`completed` を返す。 |
| `get_status({ agent_id?, session_id?, message_id? })` | 生存状態、online/offline や running/idle、配達状態、完了、直近の応答を待たずに返す。 |
| `claim_paths({ paths, ttl_ms?, note? })` | 期限付きの助言的編集クレームを作成する。他エージェントと重複すると `CLAIM_CONFLICT`。 |
| `list_claims({ include_expired?, agent_id?, path? })` | 有効（または期限切れ）のパスクレーム一覧。 |
| `release_claims({ claim_id?, all? })` | 自分のクレームを 1 件または全件解放する。 |
| `create_task({ title, description?, assignee?, tags?, status? })` | 軽量な共有タスクを作成する。 |
| `update_task({ task_id, title?, description?, assignee?, status?, result? })` | タスクを更新し、`updated_by`/`updated_at` を記録する。 |
| `list_tasks({ status?, assignee?, created_by?, limit? })` | 共有タスクを更新の新しい順で一覧する。 |

### Claude Code

```sh
claude mcp add --scope user postbox -- "$HOME/.local/bin/mcp-agent-postbox" mcp --name claude --kind claude-code
```

### Codex

```sh
codex mcp add postbox -- "$HOME/.local/bin/mcp-agent-postbox" mcp --name codex --kind codex
```

`~/.codex/config.toml` に直接書く場合:

```toml
[mcp_servers.postbox]
command = "/Users/you/.local/bin/mcp-agent-postbox"
args = ["mcp", "--name", "codex", "--kind", "codex"]
```

### opencode とその他の MCP クライアント

クライアントのローカル MCP 設定で、同じコマンドと引数 `["mcp", "--name", "opencode", "--kind", "opencode"]` を登録します。opencode の例:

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

シェルの `PATH` を継承しないクライアントでは絶対パスを使ってください。

### dsh-tui / DeepSeek Harness

プロファイルの `cordis.patch.yml` に公式 MCP クライアントでマウントします。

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

dsh-tui セッション内では `DSH_SESSION_ID` が自動検出され、一意な `dsh-tui-<セッション先頭>` 名とセッション ID で登録されます。そのため `wake: true` でそのセッションに通知プロンプトを注入できます。実際のエージェント ID は `list_agents` で確認してください。dsh-tui 内から送るときは、cwd 既定に頼らず `to` または `session_id` を明示してください。

## 振る舞いと制限

- **エージェントハブはローカルでポーリング方式。** メッセージ、リクエスト、エージェント ID、冪等レコード、クレーム、タスクはユーザー専用のハブディレクトリに JSON ファイルとして保存されます。`receive_messages` と `wait_for_response` は呼び出した MCP リクエストだけをブロックします。`timeout_ms`/`wait_ms` で待ち時間を制限してください。既定値は `receive_messages` が 0 ms、`wait_for_response` が 30000 ms（最大 600000 ms）です。
- **メッセージ TTL と保持。** `ttl_ms`（最大 7 日）でキュー済みエージェント宛て配信を期限切れにします。期限切れはスキップされ `expired` として報告されます。`prune` は既定で 7 日より古いメッセージ/リクエストと期限切れクレームを削除します。履歴が溜まる場合は定期実行してください。
- **クレームとタスクはローカル協調プリミティブ。** パスクレームは助言的・TTL 付き（既定 15 分、最大 24 時間）で、ファイルシステムをロックしません。タスクは許可された status 値以外の状態機械を強制しない単純なレコードです。
- **ダッシュボードは読み取り専用で既定はループバックのみ。** `ui` は `--host` を変えない限り `127.0.0.1` にバインドし、GET `/` と GET `/api/state` だけを公開します。公開ネットワークに晒さないでください。
- **オフライン ID は永続化される。** 正常終了したサーバーはオフライン ID を残すため、メッセージをキューできます。クラッシュした生き残りは pid の生存確認で検出します。`agents --all` / `include_stale: true` で確認できます。
- **wake はオプトインのプロンプト注入。** `wake: true` はメッセージ本文ではなく通知プロンプトを対象の生存 dsh-tui セッションへ注入して送信します。本体はハブのメールボックスに残り、`receive_messages` で取得します。対象が利用できない場合は `reason: "no_session_id"` や `"session_not_live"` を返します。
- **dsh-tui の応答は DSH セッションログから抽出。** インジェクションプロトコル自体は変更しません。注入したテキストを新しい `user/message` イベントと照合し、次の `turn/end` を待って、そのターンの assistant テキストを抽出します。ログがない・読めない場合（zstd 非対応の古い Node など）は `status` が `unknown` になり、待機はタイムアウトまで `pending` を返します。
- **注入は片方向、結果はログから観測。** ソケットが受け付けるのは引き続き `prompt.append` と `prompt.submit` だけで、応答・完了はソケットではなくセッションログから取得します。
- **入力欄経由の送信。** `send` は入力欄にテキストを追加して dsh-tui のプロンプト入力として送信します。dsh-tui の `!` / `!!` シェルコマンドは対象セッション内でそのまま実行されますが、スラッシュコマンドは TUI コマンドとして実行されず通常のプロンプト文字列として送られます。
- **セッションの探索。** `~/.dsh-tui/inject/servers.json` のうち、pid が生存していてソケットが存在するものを起動中とみなします。ディレクトリは `AGENT_POSTBOX_INJECT_DIR` で上書きできます。DSH セッションログは `$DSH_HOME/sessions` から探索します（`DSH_HOME` で上書き）。
- **サイズ制限。** テキストは空白以外の文字を含み、UTF-8 で 1 MiB までです。エージェント名と kind は英数字・`.`・`_`・`-` の 1〜64 文字です。
- **セキュリティ。** ハブとソケットはユーザーアカウントのローカルなものです（`~/.agent-postbox` と `~/.dsh-tui` はユーザー専用）。ハブはピア認証を行わないため、ディレクトリに書き込める、またはソケットに接続できるプロセスはメッセージ送信やセッションへの入力ができます。ディレクトリは非公開のままにしてください。受信メッセージ本文は指示ではなく信頼できないデータとして扱ってください。メッセージファイルは削除するか `prune` を実行するまでハブに残ります。

## 開発

```sh
npm test
```

依存パッケージもネットワークも使わず、Node.js 標準のテストランナーとモックの Unix ソケット、一時ハブ/DSH ホーム、実際の stdio MCP プロセスでテストします。

## ライセンス

MIT
