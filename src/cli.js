import process from 'node:process'
import {
  AgentError,
  DEFAULT_TIMEOUT_MS,
  MAX_TEXT_BYTES,
  errorPayload,
  exitCodeFor,
  listSessions,
  publicSession,
} from './channel.js'
import { runMcp } from './mcp.js'
import {
  DEFAULT_WAIT_MS,
  MAX_WAIT_MS,
  broadcastMessage,
  dispatchSend,
  getStatus,
  listAgents,
  listMessages,
  receiveMessages,
  waitForResponse,
} from './hub.js'
import { VERSION } from './version.js'

export const PROGRAM_NAME = 'mcp-agent-postbox'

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
    from: undefined,
    to: undefined,
    replyTo: undefined,
    idempotencyKey: undefined,
    wake: false,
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
    } else if (token === '--to' || token.startsWith('--to=')) {
      const [value, next] = parseValue(argv, index, token, '--to')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--to requires an agent or session id')
      options.to = value
      index = next
    } else if (token === '--from' || token.startsWith('--from=')) {
      const [value, next] = parseValue(argv, index, token, '--from')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--from requires an agent id')
      options.from = value
      index = next
    } else if (token === '--reply-to' || token.startsWith('--reply-to=')) {
      const [value, next] = parseValue(argv, index, token, '--reply-to')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--reply-to requires a message id')
      options.replyTo = value
      index = next
    } else if (token === '--idempotency-key' || token.startsWith('--idempotency-key=')) {
      const [value, next] = parseValue(argv, index, token, '--idempotency-key')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--idempotency-key requires a value')
      options.idempotencyKey = value
      index = next
    } else if (token === '--wake') {
      options.wake = true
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

function parseWaitValue(value, flag, allowZero = true) {
  if (!/^\d+$/.test(value)) {
    throw new AgentError('INVALID_ARGUMENT', `${flag} must be an integer in milliseconds`)
  }
  const number = Number(value)
  if (number > MAX_WAIT_MS || (!allowZero && number <= 0)) {
    throw new AgentError('INVALID_ARGUMENT', `${flag} must be between ${allowZero ? 0 : 1} and ${MAX_WAIT_MS}`)
  }
  return number
}

function parseMcpArgs(argv) {
  const options = { name: undefined, kind: undefined, help: false }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      options.help = true
    } else if (token === '--name' || token === '--agent' || token.startsWith('--name=') || token.startsWith('--agent=')) {
      const flag = token.startsWith('--agent') ? '--agent' : '--name'
      const [value, next] = parseValue(argv, index, token, flag)
      if (value === '') throw new AgentError('INVALID_ARGUMENT', `${flag} requires an agent name`)
      options.name = value
      index = next
    } else if (token === '--kind' || token.startsWith('--kind=')) {
      const [value, next] = parseValue(argv, index, token, '--kind')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--kind requires a value')
      options.kind = value
      index = next
    } else {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for mcp: ${token}`)
    }
  }
  return options
}

function parseAgentsArgs(argv) {
  const options = { json: false, all: false, kind: undefined, cwd: undefined, help: false }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      options.help = true
    } else if (token === '--json') {
      options.json = true
    } else if (token === '--all') {
      options.all = true
    } else if (token === '--kind' || token.startsWith('--kind=')) {
      const [value, next] = parseValue(argv, index, token, '--kind')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--kind requires a value')
      options.kind = value
      index = next
    } else if (token === '--cwd' || token.startsWith('--cwd=')) {
      const [value, next] = parseValue(argv, index, token, '--cwd')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--cwd requires a path')
      options.cwd = value
      index = next
    } else {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for agents: ${token}`)
    }
  }
  return options
}

function parseReceiveArgs(argv) {
  const options = { json: false, waitMs: 0, peek: false, agent: undefined, help: false }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      options.help = true
    } else if (token === '--json') {
      options.json = true
    } else if (token === '--peek') {
      options.peek = true
    } else if (token === '--agent' || token.startsWith('--agent=')) {
      const [value, next] = parseValue(argv, index, token, '--agent')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--agent requires an agent id')
      options.agent = value
      index = next
    } else if (token === '--wait' || token.startsWith('--wait=')) {
      const [value, next] = parseValue(argv, index, token, '--wait')
      options.waitMs = parseWaitValue(value, '--wait')
      index = next
    } else {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for receive: ${token}`)
    }
  }
  return options
}

function parseWaitArgs(argv) {
  const options = { json: false, messageId: undefined, timeoutMs: DEFAULT_WAIT_MS, help: false }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      options.help = true
    } else if (token === '--json') {
      options.json = true
    } else if (token === '--message' || token.startsWith('--message=')) {
      const [value, next] = parseValue(argv, index, token, '--message')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--message requires a message id')
      options.messageId = value
      index = next
    } else if (token === '--timeout' || token.startsWith('--timeout=')) {
      const [value, next] = parseValue(argv, index, token, '--timeout')
      options.timeoutMs = parseWaitValue(value, '--timeout')
      index = next
    } else {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for wait: ${token}`)
    }
  }
  if (!options.help && options.messageId === undefined) {
    throw new AgentError('INVALID_ARGUMENT', 'wait requires --message <message_id>')
  }
  return options
}

function parseStatusArgs(argv) {
  const options = { json: false, agentId: undefined, sessionId: undefined, messageId: undefined, help: false }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      options.help = true
    } else if (token === '--json') {
      options.json = true
    } else if (token === '--agent' || token.startsWith('--agent=')) {
      const [value, next] = parseValue(argv, index, token, '--agent')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--agent requires an agent id')
      options.agentId = value
      index = next
    } else if (token === '--session' || token.startsWith('--session=')) {
      const [value, next] = parseValue(argv, index, token, '--session')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--session requires a session id')
      options.sessionId = value
      index = next
    } else if (token === '--message' || token.startsWith('--message=')) {
      const [value, next] = parseValue(argv, index, token, '--message')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--message requires a message id')
      options.messageId = value
      index = next
    } else {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for status: ${token}`)
    }
  }
  return options
}

function parseBroadcastArgs(argv) {
  const options = {
    json: false,
    from: undefined,
    kind: undefined,
    cwd: undefined,
    includeOffline: false,
    wake: false,
    stdin: false,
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
    } else if (token === '--wake') {
      options.wake = true
    } else if (token === '--include-offline') {
      options.includeOffline = true
    } else if (token === '--stdin') {
      options.stdin = true
    } else if (token === '--from' || token.startsWith('--from=')) {
      const [value, next] = parseValue(argv, index, token, '--from')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--from requires an agent id')
      options.from = value
      index = next
    } else if (token === '--kind' || token.startsWith('--kind=')) {
      const [value, next] = parseValue(argv, index, token, '--kind')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--kind requires a value')
      options.kind = value
      index = next
    } else if (token === '--cwd' || token.startsWith('--cwd=')) {
      const [value, next] = parseValue(argv, index, token, '--cwd')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--cwd requires a path')
      options.cwd = value
      index = next
    } else if (token === '-') {
      options.positional.push(token)
    } else if (token.startsWith('-')) {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for broadcast: ${token} (use -- before text starting with -)`)
    } else {
      options.positional.push(token)
    }
  }
  return options
}

function parseHistoryArgs(argv) {
  const options = {
    json: false,
    agentId: undefined,
    withAgent: undefined,
    conversationId: undefined,
    limit: 20,
    help: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      options.help = true
    } else if (token === '--json') {
      options.json = true
    } else if (token === '--agent' || token.startsWith('--agent=')) {
      const [value, next] = parseValue(argv, index, token, '--agent')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--agent requires an agent id')
      options.agentId = value
      index = next
    } else if (token === '--with' || token.startsWith('--with=')) {
      const [value, next] = parseValue(argv, index, token, '--with')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--with requires an agent id')
      options.withAgent = value
      index = next
    } else if (token === '--conversation' || token.startsWith('--conversation=')) {
      const [value, next] = parseValue(argv, index, token, '--conversation')
      if (value === '') throw new AgentError('INVALID_ARGUMENT', '--conversation requires a conversation id')
      options.conversationId = value
      index = next
    } else if (token === '--limit' || token.startsWith('--limit=')) {
      const [value, next] = parseValue(argv, index, token, '--limit')
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) {
        throw new AgentError('INVALID_ARGUMENT', '--limit must be an integer between 1 and 100')
      }
      options.limit = Number(value)
      index = next
    } else {
      throw new AgentError('INVALID_ARGUMENT', `Unknown option for history: ${token}`)
    }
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
  const submitted = options.submitOnly || options.submit
  const receipt = await dispatchSend({
    from: options.from ?? 'cli',
    to: options.to,
    replyTo: options.replyTo,
    idempotencyKey: options.idempotencyKey,
    wake: options.wake,
    text,
    submit: submitted,
    timeoutMs: options.timeoutMs,
    sessionId: options.sessionId,
    pid: options.pid,
    cwd: options.cwd,
  })
  if (options.json) {
    printJson(io, receipt)
  } else if (receipt.target_kind === 'agent') {
    io.stdout.write(
      `${receipt.status === 'queued_offline' ? 'queued offline' : receipt.duplicate ? 'duplicate' : 'queued'} message ${receipt.message_id} for ${receipt.to} (from ${receipt.from})\n`,
    )
  } else {
    const actions = [receipt.appended ? 'appended' : null, receipt.submitted ? 'submitted' : null]
      .filter(Boolean)
      .join(', ')
    io.stdout.write(
      `sent to ${receipt.session.session_id} (pid ${receipt.session.pid}, ${receipt.session.cwd}): ${actions} (message ${receipt.message_id})\n`,
    )
  }
  return 0
}

async function runBroadcast(argv, io) {
  const options = parseBroadcastArgs(argv)
  if (options.help) {
    io.stdout.write(usage())
    return 0
  }
  const text = await resolveSendText(
    { ...options, submitOnly: false },
    io,
  )
  const result = await broadcastMessage({
    from: options.from ?? 'cli',
    text,
    kind: options.kind,
    cwd: options.cwd,
    includeOffline: options.includeOffline,
    wake: options.wake,
  })
  if (options.json) {
    printJson(io, result)
    return 0
  }
  if (result.sent_count === 0) {
    io.stdout.write('No matching agents.\n')
    return 0
  }
  io.stdout.write(`broadcast from ${result.from} to ${result.sent_count} agent(s)\n`)
  for (const target of result.targets) {
    io.stdout.write(
      `  ${target.agent_id} (${target.kind}) ${target.status} message ${target.message_id}\n`,
    )
  }
  return 0
}

async function runHistory(argv, io) {
  const options = parseHistoryArgs(argv)
  if (options.help) {
    io.stdout.write(usage())
    return 0
  }
  const messages = listMessages({
    agentId: options.agentId,
    withAgent: options.withAgent,
    conversationId: options.conversationId,
    limit: options.limit,
  })
  if (options.json) {
    printJson(io, { ok: true, messages })
    return 0
  }
  if (messages.length === 0) {
    io.stdout.write('No messages.\n')
    return 0
  }
  for (const message of messages) {
    io.stdout.write(
      `${message.sent_at}  ${message.from} -> ${message.to}  (${message.message_id}${message.reply_to ? `, reply to ${message.reply_to}` : ''})${message.message === null ? '' : `: ${message.message}`}\n`,
    )
  }
  return 0
}

async function runAgents(argv, io) {
  const options = parseAgentsArgs(argv)
  if (options.help) {
    io.stdout.write(usage())
    return 0
  }
  const agents = listAgents({
    includeStale: options.all,
    ...(options.kind === undefined ? {} : { kind: options.kind }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  if (options.json) {
    printJson(io, { ok: true, agents })
    return 0
  }
  if (agents.length === 0) {
    io.stdout.write(options.all ? 'No agents recorded.\n' : 'No live agents.\n')
    return 0
  }
  for (const agent of agents) {
    const state = agent.live ? 'live' : 'stale'
    const details = [
      agent.role === null || agent.role === undefined ? null : `role ${agent.role}`,
      agent.agent_state === null || agent.agent_state === undefined ? null : `state ${agent.agent_state}`,
      agent.session_id === null || agent.session_id === undefined ? null : `session ${agent.session_id}`,
    ]
      .filter(Boolean)
      .join('  ')
    io.stdout.write(
      `${agent.agent_id}  kind ${agent.kind}  ${state}  status ${agent.status}  pid ${agent.pid}  cwd ${agent.cwd}${details ? `  ${details}` : ''}\n`,
    )
  }
  return 0
}

async function runReceive(argv, io) {
  const options = parseReceiveArgs(argv)
  if (options.help) {
    io.stdout.write(usage())
    return 0
  }
  const agentId =
    options.agent ??
    process.env.AGENT_POSTBOX_AGENT_NAME ??
    process.env.DSH_TUI_AGENT_NAME ??
    'cli'
  const result = await receiveMessages({
    agentId,
    waitMs: options.waitMs,
    peek: options.peek,
  })
  if (options.json) {
    printJson(io, result)
    return 0
  }
  if (result.messages.length === 0) {
    io.stdout.write('No messages.\n')
    return 0
  }
  for (const message of result.messages) {
    io.stdout.write(
      `from ${message.from} (${message.message_id}${message.reply_to ? `, reply to ${message.reply_to}` : ''}): ${message.message}\n`,
    )
  }
  return 0
}

async function runWait(argv, io) {
  const options = parseWaitArgs(argv)
  if (options.help) {
    io.stdout.write(usage())
    return 0
  }
  const result = await waitForResponse({
    messageId: options.messageId,
    timeoutMs: options.timeoutMs,
  })
  if (options.json) {
    printJson(io, result)
    return 0
  }
  const flags = [result.completed ? 'completed' : null, result.timed_out ? 'timed out' : null]
    .filter(Boolean)
    .join(', ')
  io.stdout.write(
    `${result.message_id}: ${result.status}${flags ? ` (${flags})` : ''}${result.response === null ? '' : `\n${result.response}`}\n`,
  )
  return 0
}

async function runStatus(argv, io) {
  const options = parseStatusArgs(argv)
  if (options.help) {
    io.stdout.write(usage())
    return 0
  }
  const result = await getStatus({
    agentId: options.agentId,
    sessionId: options.sessionId,
    messageId: options.messageId,
  })
  if (options.json) {
    printJson(io, result)
    return 0
  }
  io.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
}

export function usage() {
  return `${PROGRAM_NAME} ${VERSION} — agent-to-agent messaging and dsh-tui prompt injection

Usage:
  ${PROGRAM_NAME} list [--json] [--all] [--cwd <dir>]
  ${PROGRAM_NAME} send [options] [--] <text...>
  ${PROGRAM_NAME} send --stdin [options]
  ${PROGRAM_NAME} broadcast [options] [--] <text...>
  ${PROGRAM_NAME} broadcast --stdin [options]
  ${PROGRAM_NAME} agents [--json] [--all] [--kind <kind>] [--cwd <dir>]
  ${PROGRAM_NAME} history [--agent <id>] [--with <id>] [--conversation <id>] [--limit <n>] [--json]
  ${PROGRAM_NAME} receive [--agent <id>] [--wait <ms>] [--peek] [--json]
  ${PROGRAM_NAME} wait --message <message_id> [--timeout <ms>] [--json]
  ${PROGRAM_NAME} status --agent <id> | --session <id> | --message <id> [--json]
  ${PROGRAM_NAME} mcp [--name <agent_id>] [--kind <kind>]
  ${PROGRAM_NAME} --help | --version

Agents communicate through a local file hub under ~/.agent-postbox
(override with AGENT_POSTBOX_HUB_DIR): each MCP server registers an agent id, sends
messages into another agent's mailbox, and replies to complete a request.
dsh-tui sessions are discovered from ~/.dsh-tui/inject/servers.json (override
with AGENT_POSTBOX_INJECT_DIR), receive prompts through the injection socket, and
their response/completion/status is read from the DSH session log under
$DSH_HOME/sessions (default ~/.dsh/sessions). Compressed zstd logs require a
Node.js runtime with zstd support (Node 22+).

Commands:
  list                 List live sessions (pid and socket both present)
  send                 Send to an agent (--to) or dsh-tui session; append and
                       submit (default), append only (--no-submit), or submit
                       the current input (--submit-only)
  agents               List registered agents and dsh-tui sessions with status
  receive              Consume unread messages addressed to an agent
  wait                 Wait for a reply or dsh-tui turn completion and return
                       response/status
  status               Inspect an agent, session, or message without waiting
  mcp                  Run a stdio MCP server exposing list_sessions,
                       list_agents, register_agent, send_message, reply,
                       receive_messages, wait_for_response, and get_status

list options:
      --json           Print one JSON result on stdout
      --all            Include stale discovery records
      --cwd <dir>      Only sessions whose working directory equals <dir>

send options:
      --to <id>        Target a registered agent id or dsh-tui session id
      --from <id>      Sender agent id for --to/--reply-to (default: cli)
      --reply-to <id>  Reply to a message id (keeps the conversation thread)
      --idempotency-key <key>
                       Return the original receipt when retried with the same key
      --wake           Also inject a wake prompt into the target's live dsh-tui session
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
arguments with piped stdin reads standard input. Without --to/--session/--pid/
--cwd the target is the live dsh-tui session whose cwd equals the current
directory.

agents options:
      --json           Print one JSON result on stdout
      --all            Include known offline agents and stale session records
      --kind <kind>    Only agents of this kind (e.g. codex, claude-code, dsh-tui)
      --cwd <dir>      Only agents whose working directory equals <dir>

broadcast options:
      --from <id>      Sender agent id (default: cli)
      --kind <kind>    Only send to agents of this kind
      --cwd <dir>      Only send to agents whose working directory equals <dir>
      --include-offline
                       Also queue for known offline agents
      --wake           Also inject wake prompts into targets with live dsh-tui sessions
      --stdin          Read the message from standard input
      --json           Print one JSON result on stdout

history options:
      --agent <id>     Only messages sent by or addressed to this agent
      --with <id>      Only direct messages exchanged with this agent
      --conversation <id>
                       Only messages in this conversation thread
      --limit <n>      Maximum number of messages, newest first (default: 20)
      --json           Print one JSON result on stdout

receive options:
      --agent <id>     Agent whose inbox to read (default: $AGENT_POSTBOX_AGENT_NAME
                       or cli)
      --wait <ms>      Long-poll up to <ms> for a message (default: 0)
      --peek           Do not mark returned messages as read
      --json           Print one JSON result on stdout

wait options:
      --message <id>   Message id returned by send
      --timeout <ms>   Maximum wait (default: ${DEFAULT_WAIT_MS})
      --json           Print one JSON result on stdout

status options:
      --agent <id>     Inspect a registered agent (or dsh-tui session id)
      --session <id>   Inspect a dsh-tui session id (or unique prefix)
      --message <id>   Inspect a sent message, its delivery, reply, and status
      --json           Print one JSON result on stdout

MCP server registration:
  claude mcp add --scope user dsh-tui -- ${PROGRAM_NAME} mcp --name claude --kind claude-code
  codex mcp add dsh-tui -- ${PROGRAM_NAME} mcp --name codex --kind codex

Examples:
  ${PROGRAM_NAME} list
  ${PROGRAM_NAME} send "run the test suite and summarize failures"
  ${PROGRAM_NAME} send --session 3f2a1 "review the latest diff"
  echo "fix the lint errors" | ${PROGRAM_NAME} send --cwd ~/src/app
  ${PROGRAM_NAME} send --from claude --to codex "review this patch"
  ${PROGRAM_NAME} send --from claude --to codex --wake --idempotency-key req-1 "review this patch"
  ${PROGRAM_NAME} broadcast --from claude --kind codex "please check the build"
  ${PROGRAM_NAME} history --agent claude --with codex --json
  ${PROGRAM_NAME} receive --agent codex --wait 30000 --json
  ${PROGRAM_NAME} wait --message msg-abc123 --timeout 60000 --json
  ${PROGRAM_NAME} status --session 3f2a1 --json
`
}

export async function runCli(argv = process.argv.slice(2), io = defaultIo()) {
  const jsonCommands = new Set(['list', 'send', 'broadcast', 'agents', 'history', 'receive', 'wait', 'status'])
  const wantsJson = jsonCommands.has(argv[0]) && argv.includes('--json')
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
      io.stdout.write(`${PROGRAM_NAME} ${VERSION}\n`)
      return 0
    }
    const command = argv[0]
    const rest = argv.slice(1)
    if (command === 'list') return await runList(rest, io)
    if (command === 'send') return await runSend(rest, io)
    if (command === 'broadcast') return await runBroadcast(rest, io)
    if (command === 'agents') return await runAgents(rest, io)
    if (command === 'history') return await runHistory(rest, io)
    if (command === 'receive') return await runReceive(rest, io)
    if (command === 'wait') return await runWait(rest, io)
    if (command === 'status') return await runStatus(rest, io)
    if (command === 'mcp') {
      const options = parseMcpArgs(rest)
      if (options.help) {
        io.stdout.write(usage())
        return 0
      }
      await runMcp(io, { name: options.name, kind: options.kind })
      return 0
    }
    throw new AgentError('INVALID_ARGUMENT', `Unknown command: ${command}`)
  } catch (error) {
    const payload = errorPayload(error)
    if (wantsJson) {
      printJson(io, { ok: false, error: payload })
    } else {
      io.stderr.write(`${PROGRAM_NAME}: ${payload.code}: ${payload.message}\n`)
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
