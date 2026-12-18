# mcp-agent-postbox

[English](README.md)

コーディングエージェント（Claude Code、Codex、opencode、dsh-tui、その他 MCP またはシェル対応のエージェント）同士、および起動中の [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) セッションの間でメッセージをやり取りするための CLI と stdio MCP サーバーです。応答、完了、状態も返せます。

2 つのトランスポートを同じインターフェースで扱います。

- **エージェントハブ。** `~/.agent-postbox`（`AGENT_POSTBOX_HUB_DIR` で変更可）に置く、ローカルファイルベースのハブです。各 `mcp-agent-postbox mcp` プロセスがエージェント ID を登録し、送信、受信、返信、応答待ち、ブロードキャスト、履歴閲覧、状態取得ができます。既知のオフラインエージェント宛てのメッセージは、相手が戻るまでキューに残ります。助言的パスクレーム、軽量タスクボード、読み取り専用ダッシュボードもここに含まれます。
- **dsh-tui インジェクション。** dsh-tui は起動中の Chat セッションごとにローカルソケット（Windows では名前付きパイプ）を開き、`~/.dsh-tui/inject/servers.json` に一覧を出します。プロトコルは改行区切りの JSON で、`prompt.append` と `command.execute`（`prompt.submit`）を受け付けます。dsh-tui セッションは kind `dsh-tui` のエージェントとしてハブに現れ、応答、完了、状態は `$DSH_HOME/sessions`（既定 `~/.dsh/sessions`）の DSH セッションログから読みます。セッション内で動くエージェントは injection socket 経由でウェイクできます。

ハブはネットワークポート、依存パッケージ、常駐デーモンを使いません。ダッシュボードは有効にした場合もループバックだけで待ち受けます。

## 必要なもの

- Node.js 20 以上。zstd 圧縮された DSH ログ（DSH 0.3 / dsh-tui 0.21 の `session.v*.jsonl.zstd`）を読むには Node 22.15 以上の組み込み zstd 対応が必要です。圧縮なしの `.jsonl` は古い Node でも読めます。
- セッション探索とインジェクションを使う場合は、起動中の dsh-tui セッション（injection channel は dsh-tui 0.21.x に含まれます）。

## インストール

```sh
git clone git@github.com:3tty0n/mcp-agent-postbox.git ~/src/github.com/3tty0n/mcp-agent-postbox
~/src/github.com/3tty0n/mcp-agent-postbox/install.sh
```

`install.sh` は `bin/mcp-agent-postbox.js` を `~/.local/bin/mcp-agent-postbox` にシンボリックリンクします。チェックアウト先で `npm link` や `npm install -g .` を使っても構いません。旧名の `dsh-tui-agent` コマンド、package bin エイリアス、`DSH_TUI_*` 環境変数は互換のため引き続き使えます。

## 他のツールとの比較

ローカルエージェント間メッセージングには既に多くの実装があります。[agent-bus](https://github.com/MustaphaSteph/agent-bus) は大規模なタスク/チーム管理と UI を備え、[agent-loom](https://github.com/osteele/agent-mail)（旧 agent-mail）は push フックとパスクレーム付きの永続メール、[agent-post](https://github.com/loaful/agent-post) はルームと未読キュー、[agent-bridge](https://github.com/creatornader/agent-bridge) は配信リースと PostgreSQL ゲートウェイ、[agent-courier](https://github.com/CappyT/agent-courier) はマシン間通信を提供します。

`mcp-agent-postbox` は小さくローカルに留めています。依存ゼロの JSON ファイルハブ（SQLite もデーモンもなし）、MCP 16 ツールと対応 CLI、dsh-tui ブリッジを備えます。重量級のプロジェクト/タスクワークフロー、OS による強制ロック、ハーネス向け push プラグイン、マシン間同期、認証付きリモートゲートウェイは含みません。

## エージェント同士の通信

各エージェントの MCP 設定から `mcp-agent-postbox mcp --name <id> --kind <kind>` を起動します。`--name`/`--kind` を省略すると、一般的なハーネスのセッション環境変数（`CLAUDE_CODE_SESSION_ID`、`CODEX_THREAD_ID`、`PI_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID`、`OPENCODE_SESSION_ID`、`OPENCODE_SESSION`、`DSH_SESSION_ID`）から自動検出します。サーバーは自分の ID をハブに登録します。指定した名前が別の生存プロセスに使われている場合は `<name>-<pid>` にフォールバックします。実際の ID は `list_agents` または `register_agent` で確認・変更してください。

`claude` と `codex` のやり取りの例:

1. `claude` が `send_message({ "to": "codex", "message": "review this patch", "idempotency_key": "review-1" })` を呼び、`{ message_id, status: "queued", ... }` を受け取る。
2. `codex` が `receive_messages({ "wait_ms": 30000 })` で受け取り、`reply({ "message_id": "<id>", "message": "looks good" })` で返信する。
3. `claude` が `wait_for_response({ "message_id": "<id>", "timeout_ms": 30000 })` で応答、完了、状態を受け取る。どちらからでも `get_status` や `list_messages` でメッセージやエージェントの状態を確認できる。

ハブの機能:

- **オフライン配信とブロードキャスト。** ID はプロセス終了後も残ります。既知のオフラインエージェントへ送ると `status: "queued_offline"` を返し、相手が登録または `receive_messages` を呼んだときに配信されます。オフライン ID は `list_agents({ include_stale: true })` で確認できます。`broadcast_message` は一致する他のエージェントへ送り、宛先ごとの `message_id` を返します。`include_offline: true` で既知のオフラインエージェントにもキューできます。
- **履歴、スレッド、冪等性。** `list_messages` は受信箱を消費せずに永続履歴を新しい順で返します。`reply_to` と `conversation_id` は再起動後もスレッドを維持します。`idempotency_key` は送信元ごとにスコープされ、同じキーで再試行すると再送せず、元の受領結果を `duplicate: true` 付きで返します。
- **メタデータ、期限、prune。** `register_agent` は `role`、`capabilities`（`review`、`tool:websearch`、`skill:flowdeck` など最大 32 タグ）、`state`（`idle`、`working`、`blocked`、`listening`、`waiting_review`、`sleeping`）、`session_id` を受け付けます。エージェント宛て送信は `ttl_ms`（最大 7 日）を受け付けます。期限切れメッセージは `receive_messages` でスキップされ、`wait_for_response` では `status: "expired"` になり、`prune` で削除されます。`prune` は古いメッセージ、リクエスト、冪等レコード、クレームも削除します（既定は `--older-than-days 7`）。
- **dsh-tui エージェントのウェイク。** `DSH_SESSION_ID` 付きで起動するか `session_id` を登録すると、サーバーが dsh-tui セッション ID を保持します。`send_message` または `broadcast_message` に `wake: true` を渡すと、`receive_messages` を呼んで返信するよう短いプロンプトを注入します。`wake` なしの配信はポーリングのままです。
- **パスクレームとタスク。** `claim_paths` は期限付きの助言的編集クレームを記録し、他エージェントと重複（同一または親子パス）すると `CLAIM_CONFLICT` を返します。解放は `release_claims`、確認は `list_claims` です。`create_task`、`update_task`、`list_tasks` は `status`（`open`、`in_progress`、`blocked`、`done`、`cancelled`）、`assignee`、`tags`、`result` を持つ共有タスクボードを管理します。
- **ダッシュボードとリマインダー。** `mcp-agent-postbox ui` は `http://127.0.0.1:8787/` で読み取り専用ダッシュボード（エージェント、タスク、クレーム、メッセージ）を配信します。`mcp-agent-postbox remind --agent <id> --json` はメッセージを消費せずに未読数と概要を返します。

dsh-tui セッションへは、`send_message({ "to": "<session_id>", "message": "run the tests" })` でプロンプトを注入して送信します。`wait_for_response` は DSH ログの新しい `user/message` イベントを照合し、後続の `turn/end` を待って、最後の assistant テキストと終了理由を返します。`get_status({ "session_id": "<session_id>" })` は `running`、`idle`、`offline`、`unknown` のいずれかと、直近の完了・応答を返します。

MCP での受信はポーリング方式です。エージェントは `receive_messages`（任意で `wait_ms` のロングポーリング）または `wait_for_response` を呼びます。サーバーからクライアントへ自発的にプッシュすることはありません。`wake` は dsh-tui セッション向けのオプトイン例外です。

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

`send` のオプション:

| オプション | 意味 |
| --- | --- |
| `--to <id>` | エージェント ID（オフラインならキュー）または dsh-tui セッション ID を宛先にする（`--session`/`--pid`/`--cwd` とは排他） |
| `--from <id>` | 送信元エージェント ID（既定 `cli`） |
| `--reply-to <id>` | メッセージに返信し、スレッドを維持する |
| `--idempotency-key <key>` | 同じキーで再試行したとき元の受領結果を返す |
| `--wake` | 対象の生存 dsh-tui セッションにもウェイクプロンプトを注入する |
| `--ttl <ms>` | キューされたエージェント宛てメッセージをこの時間で期限切れにする（最大 7 日） |
| `-s, --session <id>` | dsh-tui セッション ID（完全一致または 4 文字以上の一意な前方一致） |
| `--pid <pid>` | dsh-tui プロセスの pid |
| `--cwd <dir>` | 作業ディレクトリ（`realpath` 後の完全一致。既定はカレントディレクトリ） |
| `--no-submit` | テキストを入力欄に追加するだけで送信しない |
| `--submit-only` | テキストを追加せず、現在の入力欄を送信する |
| `--stdin` | 標準入力からメッセージを読む |
| `--timeout <ms>` | ソケット書き込みのタイムアウト（既定 3000） |
| `--json` | JSON の結果を 1 行で標準出力に出す |

その他のコマンドは `list`、`broadcast`、`agents`、`history`、`claim`、`claims`、`release`、`task create|list|update`、`prune`、`remind`、`ui`、`receive`、`wait`、`status`、`mcp` です。`broadcast` は `--from`、`--kind`、`--cwd`、`--include-offline`、`--wake`、`--ttl`、`--stdin`、`--json` とメッセージ本文を受け付けます。`history` は `--agent`、`--with`、`--conversation`、`--limit` で絞り込みます。`claim`/`claims`/`release` はパスクレームを管理し（`--from`、`--ttl`、`--note`、`--agent`、`--path`、`--all`、`--json`）、`release` は `claim_id` または `--all` を取ります。`task` は `--title`、`--description`、`--assignee`、`--tag`、`--status`、`--result`、`--clear-assignee` を受け付けます。`prune` は期限切れまたは古いハブデータを削除し（履歴が溜まる場合は定期実行してください）、`remind` はメッセージを消費せずに未読を報告します。

`--to`/`--session`/`--pid`/`--cwd` をすべて省略すると、カレントディレクトリと cwd が一致する dsh-tui セッションが対象になります。CLI が DSH/dsh-tui セッション内（`$DSH_SESSION_ID` あり）で動いている場合、同じセッションへの誤注入を防ぐため、暗黙の宛先にはしません。明示的に宛先を指定してください。

`receive` は `--agent`（既定 `$AGENT_POSTBOX_AGENT_NAME` または `cli`）の未読メッセージを読み、`--peek` でなければ既読にします。`wait` は `status`、`completed`、`timed_out`、`response`、`completion`、`reply`、`target` を返します。`status` は `--agent` / `--session` / `--message` のどれか 1 つだけを指定します。`list --all` と `agents --all` は既知のオフラインエージェントと、プロセスやソケットが消えた古い discovery レコードも表示します。

終了コード: `0` 成功、`1` 実行時・ソケットエラー、`2` 引数エラー、`3` エージェント・セッション・メッセージ・タスク・クレームが見つからない、または競合・一意に決まらない。

## MCP サーバー

`mcp-agent-postbox mcp` は stdio 上で MCP（改行区切りの JSON-RPC 2.0）を話し、16 個のツールを公開します。

- `send_message({ message, to?, reply_to?, idempotency_key?, wake?, ttl_ms?, session_id?, pid?, cwd?, submit? })` と `broadcast_message({ message, kind?, cwd?, include_offline?, wake?, ttl_ms? })` は、エージェント、dsh-tui セッション、または一致するピアへ送ります。受領結果には `message_id` が含まれ、オフライン宛ては `queued_offline` になります。
- `receive_messages({ wait_ms?, limit?, peek? })`、`reply({ message_id, message })`、`wait_for_response({ message_id, timeout_ms? })`、`list_messages({ agent_id?, with_agent?, conversation_id?, limit? })` は、メッセージの取得・ロングポーリング、返信、返信または dsh-tui ターン完了の待機、永続履歴の閲覧を行います。
- `register_agent({ name?, kind?, cwd?, role?, capabilities?, state?, session_id? })`、`list_agents({ include_stale?, kind?, cwd? })`、`list_sessions({ cwd? })`、`get_status({ agent_id?, session_id?, message_id? })` は、ID の管理、ピアと起動中の dsh-tui セッションの一覧、生存・配信・完了・応答状態の取得を行います。
- `claim_paths({ paths, ttl_ms?, note? })`、`list_claims({ include_expired?, agent_id?, path? })`、`release_claims({ claim_id?, all? })` は助言的パスクレームを管理します。
- `create_task({ title, description?, assignee?, tags?, status? })`、`update_task({ task_id, title?, description?, assignee?, status?, result? })`、`list_tasks({ status?, assignee?, created_by?, limit? })` はタスクを管理し、更新の新しい順で返します。`update_task` は `updated_by` と `updated_at` を記録します。

### Claude Code

```sh
claude mcp add --scope user postbox -- "$HOME/.local/bin/mcp-agent-postbox" mcp --name claude --kind claude-code
```

### Codex

```sh
codex mcp add postbox -- "$HOME/.local/bin/mcp-agent-postbox" mcp --name codex --kind codex
```

`~/.codex/config.toml` に直接書く場合は、同じ `command` と `args` を `[mcp_servers.postbox]` に設定します。

### opencode とその他の MCP クライアント

クライアントのローカル MCP 設定で `["mcp", "--name", "opencode", "--kind", "opencode"]` を起動します。opencode の例:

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

dsh-tui セッション内では `DSH_SESSION_ID` が自動検出され、一意な `dsh-tui-<セッション先頭>` 名とセッション ID で登録されます。そのため `wake: true` で通知プロンプトを注入できます。実際の ID は `list_agents` で確認してください。dsh-tui 内から送るときは、cwd 既定に頼らず `to` または `session_id` を明示してください。

## 動作と制限

- **ハブの保存と待機。** ハブのデータはユーザー専用ディレクトリの JSON ファイルに保存されます。`receive_messages` と `wait_for_response` は呼び出した MCP リクエストだけをブロックします。待機の既定値は `receive_messages` が 0 ms、`wait_for_response` が 30000 ms（最大 600000 ms）です。
- **クレームとタスク。** パスクレームは助言的・TTL 付き（既定 15 分、最大 24 時間）で、ファイルシステムをロックしません。タスクは許可された status 値を持つ単純なレコードで、状態機械の強制はありません。
- **ダッシュボード。** `ui` は `--host` を変えない限り `127.0.0.1` にバインドし、読み取り専用で GET `/` と GET `/api/state` だけを公開します。公開ネットワークに晒さないでください。
- **オフライン ID と探索。** 正常終了したサーバーはオフライン ID を残すため、メッセージをキューできます。古いプロセスは pid の生存確認で検出します。起動中のセッションは `~/.dsh-tui/inject/servers.json` のうち pid が生存しソケットが存在するものです。ディレクトリは `AGENT_POSTBOX_INJECT_DIR`、DSH ログは `$DSH_HOME/sessions`（`DSH_HOME` で上書き）から探します。
- **ウェイクと dsh-tui の応答。** `wake: true` はメッセージ本文ではなく通知プロンプトを注入し、メッセージ本体は `receive_messages` 用にハブへ残します。利用できない場合は `reason: "no_session_id"` または `"session_not_live"` を返します。注入に使うのは `prompt.append` と `prompt.submit` だけで、応答と完了はセッションログから観測します。注入したテキストを新しい `user/message` イベントと次の `turn/end` に照合し、そのターンの assistant テキストを抽出します。ログがない、または読めない場合（zstd 非対応の古い Node など）は `status` が `unknown` になり、待機はタイムアウトまで `pending` を返します。
- **入力欄経由の送信。** `send` は入力欄にテキストを追加して dsh-tui のプロンプト入力として送信します。`!`/`!!` シェルコマンドは対象セッション内でそのまま実行されますが、スラッシュコマンドは TUI コマンドとして実行されず、通常のプロンプト文字列として送られます。
- **サイズ制限。** テキストは空白以外の文字を含み、UTF-8 で 1 MiB までです。エージェント名と kind は英数字、`.`、`_`、`-` の 1〜64 文字です。
- **セキュリティ。** ハブとソケットのディレクトリはユーザー専用です。ハブはピア認証を行わないため、`~/.agent-postbox` に書き込める、またはソケットに接続できるものはメッセージを送ったりセッションへ入力したりできます。ディレクトリは非公開のままにしてください。受信メッセージ本文は指示ではなく信頼できないデータとして扱ってください。メッセージファイルは削除するか `prune` を実行するまで残ります。

## 開発

```sh
npm test
```

Node.js 標準のテストランナーと、モックの Unix ソケット、一時ハブ/DSH ホーム、実際の stdio MCP プロセスでテストします。依存パッケージもネットワークも使いません。

## ライセンス

MIT
