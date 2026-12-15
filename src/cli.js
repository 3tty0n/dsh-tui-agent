import process from 'node:process'
import {
  AgentError,
  DEFAULT_TIMEOUT_MS,
  MAX_TEXT_BYTES,
  errorPayload,
  exitCodeFor,
  listSessions,
  publicSession,
  resolveTarget,
  sendToTarget,
} from './channel.js'
import { runMcp } from './mcp.js'
import { VERSION } from './version.js'

function defaultIo() {
  return { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }
}

function parseValue(args, index, token, flag) {
  const equal = token.indexOf('=')
  if (equal >= 0) return [token.slice(equal + 1), index]
  const value = args[index + 1]
  if (value === undefined) throw new AgentError('INVALID_ARGUMENT', `${flag} requires a value`)
  return [value, index + 1]
}

function parseListArgs(argv) {
  const options = { json: false, all: false, cwd: undefined, help: false }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      options.help = true
    } else if (token === '--json') {
      options.json = true
    } else if (token === '--all') {
      options.all = true
    } else if (token === '--cwd' || token.startsWith('--cwd=')) {
      const [value, next] = parseValue(argv, index, token, '--cwd')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--cwd requires a path')
      options.cwd = value
      index = next
    } else {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for list: ${token}`)
    }
  }
  return options
}

function parseSendArgs(argv) {
  const options = {
    json: false,
    submit: true,
    submitOnly: false,
    stdin: false,
    sessionId: undefined,
    pid: undefined,
    cwd: undefined,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
    positional: [],
  }
  let literal = false
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (literal) {
      options.positional.push(token)
      continue
    }
    if (token === '--') {
      literal = true
    } else if (token === '-h' || token === '--help') {
      options.help = true
    } else if (token === '--json') {
      options.json = true
    } else if (token === '--no-submit') {
      options.submit = false
    } else if (token === '--submit-only') {
      options.submitOnly = true
    } else if (token === '--stdin') {
      options.stdin = true
    } else if (token === '-s' || token === '--session' || token.startsWith('--session=')) {
      const flag = token === '-s' ? '--session' : token
      const [value, next] = parseValue(argv, index, flag, '--session')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--session requires a session id')
      options.sessionId = value
      index = next
    } else if (token === '--pid' || token.startsWith('--pid=')) {
      const [value, next] = parseValue(argv, index, token, '--pid')
      if (!/^\d+$/.test(value) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) {
        throw new AgentError('INVALID_ARGUMENT', '--pid must be a positive integer')
      }
      options.pid = Number(value)
      index = next
    } else if (token === '--cwd' || token.startsWith('--cwd=')) {
      const [value, next] = parseValue(argv, index, token, '--cwd')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--cwd requires a path')
      options.cwd = value
      index = next
    } else if (token === '--timeout' || token.startsWith('--timeout=')) {
      const [value, next] = parseValue(argv, index, token, '--timeout')
      if (!/^\d+$/.test(value) || Number(value) <= 0 || Number(value) > 2147483647) {
        throw new AgentError('INVALID_ARGUMENT', '--timeout must be a positive integer in milliseconds')
      }
      options.timeoutMs = Number(value)
      index = next
    } else if (token === '-') {
      options.positional.push(token)
    } else if (token.startsWith('-')) {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for send: ${token} (use -- before text starting with -)`)
    } else {
      options.positional.push(token)
    }
  }
  if (options.submitOnly && options.submit === false) {
    throw new AgentError('INVALID_ARGUMENT', '--submit-only cannot be combined with --no-submit')
  }
  return options
}

function readStdin(io) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    const stream = io.stdin
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk, 'utf8')
      if (bytes > MAX_TEXT_BYTES) {
        reject(new AgentError('INVALID_ARGUMENT', 'Standard input exceeds the 1 MiB limit'))
        stream.destroy()
        return
      }
      chunks.push(chunk)
    })
    stream.on('end', () => resolve(chunks.join('')))
    stream.on('error', reject)
  })
}

async function resolveSendText(options, io) {
  if (options.submitOnly) {
    if (options.positional.length > 0 || options.stdin) {
      throw new AgentError('INVALID_ARGUMENT', '--submit-only does not accept message text')
    }
    return undefined
  }
  if (options.stdin) {
    if (options.positional.length > 0) {
      throw new AgentError('INVALID_ARGUMENT', '--stdin cannot be combined with message arguments')
    }
    return await readStdin(io)
  }
  if (options.positional.length === 1 && options.positional[0] === '-') return await readStdin(io)
  if (options.positional.includes('-')) {
    throw new AgentError('INVALID_ARGUMENT', 'The stdin marker - must be the only message argument')
  }
  if (options.positional.length > 0) return options.positional.join(' ')
  if (!io.stdin.isTTY) return await readStdin(io)
  throw new AgentError('INVALID_ARGUMENT', 'A message is required (pass text, --stdin, or pipe standard input)')
}

function printJson(io, value) {
  io.stdout.write(`${JSON.stringify(value)}\n`)
}

function formatSessionLine(session) {
  const started = new Date(session.startedAt).toISOString()
  const state = session.live ? '' : '  (stale)'
  return `${session.sessionId}  pid ${session.pid}  started ${started}  cwd ${session.cwd}${state}`
}

async function runList(argv, io) {
  const options = parseListArgs(argv)
  if (options.help) {
    io.stdout.write(usage())
    return 0
  }
  const sessions = listSessions({
    includeStale: options.all,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  if (options.json) {
    printJson(io, { ok: true, sessions: sessions.map(publicSession) })
    return 0
  }
  if (sessions.length === 0) {
    io.stdout.write(options.all ? 'No dsh-tui sessions recorded.\n' : 'No running dsh-tui sessions.\n')
    return 0
  }
  io.stdout.write(`${sessions.map(formatSessionLine).join('\n')}\n`)
  return 0
}

async function runSend(argv, io) {
  const options = parseSendArgs(argv)
  if (options.help) {
    io.stdout.write(usage())
    return 0
  }
  const text = await resolveSendText(options, io)
  const target = resolveTarget({ sessionId: options.sessionId, pid: options.pid, cwd: options.cwd })
  const submitted = options.submitOnly || options.submit
  await sendToTarget(target, { text, submit: submitted, timeoutMs: options.timeoutMs })
  const appended = text !== undefined
  const receipt = { ok: true, session: publicSession(target), appended, submitted }
  if (options.json) {
    printJson(io, receipt)
  } else {
    const actions = [appended ? 'appended' : null, submitted ? 'submitted' : null].filter(Boolean).join(', ')
    io.stdout.write(`sent to ${target.sessionId} (pid ${target.pid}, ${target.cwd}): ${actions}\n`)
  }
  return 0
}

export function usage() {
  return `dsh-tui-agent ${VERSION} — send prompts to running dsh-tui sessions

Usage:
  dsh-tui-agent list [--json] [--all] [--cwd <dir>]
  dsh-tui-agent send [options] [--] <text...>
  dsh-tui-agent send --stdin [options]
  dsh-tui-agent mcp
  dsh-tui-agent --help | --version

Sessions are discovered from ~/.dsh-tui/inject/servers.json (override with
DSH_TUI_INJECT_DIR). Messages go over dsh-tui's local injection socket as
newline-delimited JSON: prompt.append, then command.execute prompt.submit.
Delivery is one-way: the target session's reply or completion is not returned.
The text is submitted through the prompt input; dsh-tui's !/!! shell-command
prefixes still work, but slash commands are sent as ordinary prompt text, not
executed as TUI slash commands.

Commands:
  list                 List live sessions (pid and socket both present)
  send                 Append text and submit it (default), append only
                       (--no-submit), or submit the current input
                       (--submit-only)
  mcp                  Run a stdio MCP server exposing list_sessions and
                       send_message tools

list options:
      --json           Print one JSON result on stdout
      --all            Include stale discovery records
      --cwd <dir>      Only sessions whose working directory equals <dir>

send options:
  -s, --session <id>   Target session id (exact or unique prefix >= 4 chars)
      --pid <pid>      Target dsh-tui process id
      --cwd <dir>      Target working directory (exact match after realpath;
                       default: current directory)
      --no-submit      Append text to the input box without submitting it
      --submit-only    Submit the current input without appending text
      --stdin          Read the message from standard input
      --timeout <ms>   Socket write deadline (default: ${DEFAULT_TIMEOUT_MS})
      --json           Print one JSON result on stdout
  --                   Treat remaining arguments as message text

Message source: positional arguments are joined with spaces; a lone - or no
arguments with piped stdin reads standard input. Without --session/--pid/--cwd
the target is the live session whose cwd equals the current directory.

MCP server registration:
  claude mcp add --scope user dsh-tui -- dsh-tui-agent mcp
  codex mcp add dsh-tui -- dsh-tui-agent mcp

Examples:
  dsh-tui-agent list
  dsh-tui-agent send "run the test suite and summarize failures"
  dsh-tui-agent send --session 3f2a1 "review the latest diff"
  echo "fix the lint errors" | dsh-tui-agent send --cwd ~/src/app
`
}

export async function runCli(argv = process.argv.slice(2), io = defaultIo()) {
  const wantsJson = (argv[0] === 'list' || argv[0] === 'send') && argv.includes('--json')
  try {
    if (argv.length === 0) {
      io.stdout.write(usage())
      return 0
    }
    const first = argv[0]
    if (first === '-h' || first === '--help') {
      io.stdout.write(usage())
      return 0
    }
    if (first === '-V' || first === '--version') {
      io.stdout.write(`dsh-tui-agent ${VERSION}\n`)
      return 0
    }
    const command = argv[0]
    const rest = argv.slice(1)
    if (command === 'list') return await runList(rest, io)
    if (command === 'send') return await runSend(rest, io)
    if (command === 'mcp') {
      if (rest.length > 0) {
        if (rest.includes('-h') || rest.includes('--help')) {
          io.stdout.write(usage())
          return 0
        }
        throw new AgentError('INVALID_ARGUMENT', `mcp takes no arguments: ${rest.join(' ')}`)
      }
      await runMcp(io)
      return 0
    }
    throw new AgentError('INVALID_ARGUMENT', `Unknown command: ${command}`)
  } catch (error) {
    const payload = errorPayload(error)
    if (wantsJson) {
      printJson(io, { ok: false, error: payload })
    } else {
      io.stderr.write(`dsh-tui-agent: ${payload.code}: ${payload.message}\n`)
      const sessions = payload.details && Array.isArray(payload.details.sessions) ? payload.details.sessions : null
      if (sessions !== null) {
        for (const session of sessions) {
          io.stderr.write(`  ${session.session_id}  pid ${session.pid}  cwd ${session.cwd}\n`)
        }
      }
    }
    return exitCodeFor(error)
  }
}
