# dsh-tui-agent

[English](README.md)

[Claude Code](https://claude.com/claude-code) や [Codex](https://github.com/openai/codex) などの外部エージェントから、起動中の [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) セッションにプロンプトを送るための CLI と stdio MCP サーバーです。

dsh-tui は起動中の Chat セッションごとに `~/.dsh-tui/inject/` 配下のローカルソケット（Windows では名前付きパイプ）を開き、`~/.dsh-tui/inject/servers.json` に一覧を書き出します。プロトコルは改行区切りの JSON です。

```json
{"type":"prompt.append","text":"run the tests"}
{"type":"command.execute","command":"prompt.submit"}
```

このパッケージはその injection channel を Node.js の依存なしツールとしてラップし、エージェントから `dsh-tui-agent send ...` の実行や MCP ツール呼び出しで利用できるようにします。

## 必要なもの

- Node.js 20 以上
- 起動中の dsh-tui セッション（injection channel は dsh-tui 0.21.x に含まれます）

## インストール

```sh
git clone git@github.com:3tty0n/dsh-tui-agent.git ~/src/github.com/3tty0n/dsh-tui-agent
~/src/github.com/3tty0n/dsh-tui-agent/install.sh
```

`install.sh` は `bin/dsh-tui-agent.js` を `~/.local/bin/dsh-tui-agent` にシンボリックリンクします。チェックアウト先で `npm link` や `npm install -g .` を使っても構いません。

## CLI

```sh
dsh-tui-agent list [--json] [--all] [--cwd <dir>]
dsh-tui-agent send [options] [--] <text...>
dsh-tui-agent send --stdin [options]
dsh-tui-agent mcp
```

例:

```sh
# 起動中のセッションと作業ディレクトリを確認する。
dsh-tui-agent list

# カレントディレクトリと同じ cwd のセッションに送る。
dsh-tui-agent send "run the test suite and summarize failures"

# セッション ID（完全一致、または 4 文字以上の一意な前方一致）や pid で指定する。
dsh-tui-agent send --session 3f2a1 "review the latest diff"

# 標準入力から複数行を送る。--no-submit なら入力欄に置くだけ。
git diff | dsh-tui-agent send --cwd ~/src/app
dsh-tui-agent send --no-submit --session 3f2a1 "first part "
dsh-tui-agent send --submit-only --session 3f2a1
```

`send` のオプション:

| オプション | 意味 |
| --- | --- |
| `-s, --session <id>` | 対象セッション ID（完全一致または 4 文字以上の一意な前方一致） |
| `--pid <pid>` | 対象 dsh-tui プロセスの pid |
| `--cwd <dir>` | 対象の作業ディレクトリ（`realpath` 後の完全一致。省略時はカレントディレクトリ） |
| `--no-submit` | テキストを入力欄に追加するだけで送信しない |
| `--submit-only` | テキストを追加せず、現在の入力欄を送信する |
| `--stdin` | 標準入力からメッセージを読む |
| `--timeout <ms>` | ソケット書き込みのタイムアウト（既定 3000） |
| `--json` | JSON の結果を 1 行で標準出力に出す |

`--session`・`--pid`・`--cwd` はどれか 1 つだけ指定できます。どれも省略した場合はカレントディレクトリと cwd が一致するセッションを選びます。複数のセッションが一致した場合は候補を表示して失敗するので、`--session` で選んでください。

終了コード: `0` 成功、`1` 実行時・ソケットエラー、`2` 引数エラー、`3` セッションが見つからない・一意に決まらない。

`list --all` はプロセスやソケットが消えた古い discovery レコードも表示します。

## MCP サーバー

`dsh-tui-agent mcp` は stdio 上で MCP（改行区切りの JSON-RPC 2.0）を話し、2 つのツールを公開します。

- `list_sessions({ cwd? })` — 起動中のセッションの `session_id`、`pid`、`cwd`、`socket_path`、`started_at`、`live` を返す。
- `send_message({ message, session_id?, pid?, cwd?, submit? })` — 対象セッションの入力欄にテキストを追加し、既定では送信まで行う。ソケットへの書き込みが完了すると JSON の受領結果を返す。

### Claude Code

```sh
claude mcp add --scope user dsh-tui -- "$HOME/.local/bin/dsh-tui-agent" mcp
```

### Codex

```sh
codex mcp add dsh-tui -- "$HOME/.local/bin/dsh-tui-agent" mcp
```

`~/.codex/config.toml` に直接書く場合は次の通りです。

```toml
[mcp_servers.dsh-tui]
command = "/Users/you/.local/bin/dsh-tui-agent"
args = ["mcp"]
```

ほかの MCP クライアントでもコマンド `dsh-tui-agent`、引数 `["mcp"]` で起動できます（シェルの `PATH` を継承しないクライアントでは絶対パスを使ってください）。MCP 非対応のエージェントはシェルツールから CLI を呼べます。

MCP サーバーのプロセスがプロジェクトディレクトリで動いている場合、セレクタなしの `send_message` はその cwd のセッションを対象にします。同じディレクトリに複数セッションがあるときは、先に `list_sessions` を呼んで `session_id` を指定してください。

## 振る舞いと制限

- **片方向の送信。** 成功時に保証できるのは、改行区切りの JSON をセッションのソケットに書き込んだところまでです。応答チャンネルはなく、対象セッションのモデル出力・受理結果・完了は CLI にも MCP ツールにも返りません。
- **入力欄経由の送信。** `send` は入力欄にテキストを追加して dsh-tui のプロンプト入力として送信します。dsh-tui の `!` / `!!` シェルコマンドは対象セッション内でそのまま実行されますが、スラッシュコマンドは TUI コマンドとして実行されず通常のプロンプト文字列として送られます。
- **セッションの探索。** `~/.dsh-tui/inject/servers.json` のうち、pid が生存していてソケットが存在するものを起動中とみなします。ディレクトリは `DSH_TUI_INJECT_DIR` で上書きできます。
- **サイズ制限。** テキストは空白以外の文字を含み、UTF-8 で 1 MiB までです。1 メッセージは 1 行の JSON なので、テキスト中の改行は JSON エスケープされます。
- **セキュリティ。** ソケットはユーザーアカウントのローカルなもの（`~/.dsh-tui` は dsh-tui が作成）です。接続できるプロセスはセッションへ入力できるため、ソケットディレクトリは非公開のままにしてください。

## 開発

```sh
npm test
```

依存パッケージもネットワークも使わず、Node.js 標準のテストランナーとモックの Unix ソケットでテストします。

## ライセンス

MIT
