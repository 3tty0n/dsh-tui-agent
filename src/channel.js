import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const MAX_TEXT_BYTES = 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 3000

export class AgentError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'AgentError'
    this.code = code
    this.details = details
  }
}

export function errorPayload(error) {
  if (error instanceof AgentError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    }
  }
  return {
    code: 'INTERNAL_ERROR',
    message: error instanceof Error ? error.message : String(error),
  }
}

export function exitCodeFor(error) {
  if (!(error instanceof AgentError)) return 1
  if (error.code === 'INVALID_ARGUMENT') return 2
  if (
    error.code === 'SESSION_NOT_FOUND' ||
    error.code === 'AMBIGUOUS_SESSION' ||
    error.code === 'AGENT_NOT_FOUND' ||
    error.code === 'MESSAGE_NOT_FOUND' ||
    error.code === 'CLAIM_NOT_FOUND' ||
    error.code === 'CLAIM_CONFLICT' ||
    error.code === 'TASK_NOT_FOUND'
  ) {
    return 3
  }
  return 1
}

export function injectDir() {
  return (
    process.env.AGENT_POSTBOX_INJECT_DIR ||
    process.env.DSH_TUI_INJECT_DIR ||
    path.join(os.homedir(), '.dsh-tui', 'inject')
  )
}

export function serversFile() {
  return path.join(injectDir(), 'servers.json')
}

export function normalizePath(value) {
  const resolved = path.resolve(value)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

export function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

function socketExists(socketPath) {
  if (process.platform === 'win32' && socketPath.startsWith('\\\\.\\pipe\\')) return true
  return fs.existsSync(socketPath)
}

function readRecords() {
  let raw
  try {
    raw = fs.readFileSync(serversFile(), 'utf8')
  } catch {
    return []
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const records = []
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (typeof entry.pid !== 'number' || !Number.isInteger(entry.pid) || entry.pid <= 0) continue
    if (typeof entry.sessionId !== 'string' || entry.sessionId === '') continue
    if (typeof entry.cwd !== 'string' || typeof entry.socketPath !== 'string') continue
    if (typeof entry.startedAt !== 'number' || !Number.isFinite(entry.startedAt)) continue
    records.push(entry)
  }
  // Keep the newest record per session if a stale duplicate survived a crash.
  const bySession = new Map()
  for (const record of records) {
    const previous = bySession.get(record.sessionId)
    if (previous === undefined || record.startedAt >= previous.startedAt) bySession.set(record.sessionId, record)
  }
  return [...bySession.values()]
}

export function listSessions(options = {}) {
  const includeStale = options.includeStale === true
  let sessions = readRecords().map((record) => ({
    ...record,
    live: isPidAlive(record.pid) && socketExists(record.socketPath),
  }))
  if (!includeStale) sessions = sessions.filter((session) => session.live)
  if (options.cwd !== undefined) {
    const wanted = normalizePath(options.cwd)
    sessions = sessions.filter((session) => normalizePath(session.cwd) === wanted)
  }
  sessions.sort((a, b) => b.startedAt - a.startedAt)
  return sessions
}

export function publicSession(session) {
  return {
    session_id: session.sessionId,
    pid: session.pid,
    cwd: session.cwd,
    socket_path: session.socketPath,
    started_at: new Date(session.startedAt).toISOString(),
    live: session.live,
  }
}

export function resolveTarget(selector) {
  const provided = []
  if (selector.sessionId !== undefined) provided.push('session_id')
  if (selector.pid !== undefined) provided.push('pid')
  if (selector.cwd !== undefined) provided.push('cwd')
  if (provided.length > 1) {
    throw new AgentError('INVALID_ARGUMENT', `Specify only one of ${provided.join(', ')}`)
  }

  const live = listSessions()
  if (live.length === 0) {
    throw new AgentError('SESSION_NOT_FOUND', `No running dsh-tui sessions found in ${serversFile()}`, {
      sessions: [],
    })
  }

  let matches
  if (selector.sessionId !== undefined) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(selector.sessionId)) {
      throw new AgentError('INVALID_ARGUMENT', 'session_id must be a session id or prefix')
    }
    matches = live.filter((session) => session.sessionId === selector.sessionId)
    if (matches.length === 0 && selector.sessionId.length >= 4) {
      matches = live.filter((session) => session.sessionId.startsWith(selector.sessionId))
    }
  } else if (selector.pid !== undefined) {
    matches = live.filter((session) => session.pid === selector.pid)
  } else {
    const wanted = normalizePath(selector.cwd !== undefined ? selector.cwd : process.cwd())
    matches = live.filter((session) => normalizePath(session.cwd) === wanted)
  }

  if (matches.length === 0) {
    throw new AgentError('SESSION_NOT_FOUND', 'No running dsh-tui session matches the selector', {
      sessions: live.map(publicSession),
    })
  }
  if (matches.length > 1) {
    throw new AgentError('AMBIGUOUS_SESSION', 'More than one running dsh-tui session matches the selector', {
      sessions: matches.map(publicSession),
    })
  }
  return matches[0]
}

export function buildPayload(text, submit = true) {
  const messages = []
  if (text !== undefined) {
    if (typeof text !== 'string') {
      throw new AgentError('INVALID_ARGUMENT', 'Message text must be a string')
    }
    if (text.trim() === '') {
      throw new AgentError('INVALID_ARGUMENT', 'Message text must contain non-whitespace characters')
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
      throw new AgentError('INVALID_ARGUMENT', 'Message text exceeds the 1 MiB limit')
    }
    messages.push({ type: 'prompt.append', text })
  }
  if (submit) messages.push({ type: 'command.execute', command: 'prompt.submit' })
  if (messages.length === 0) {
    throw new AgentError('INVALID_ARGUMENT', 'Nothing to send')
  }
  return messages.map((message) => JSON.stringify(message)).join('\n') + '\n'
}

function mapSocketError(error, socketPath) {
  if (error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')) {
    return new AgentError(
      'SESSION_UNREACHABLE',
      `dsh-tui injection socket is not accepting connections: ${socketPath}`,
    )
  }
  if (error && error.code === 'EACCES') {
    return new AgentError(
      'PERMISSION_DENIED',
      `Permission denied opening dsh-tui injection socket: ${socketPath}`,
    )
  }
  return new AgentError(
    'SOCKET_ERROR',
    `Failed to write to dsh-tui injection socket ${socketPath}: ${error ? error.message : String(error)}`,
  )
}

export function writePayload(socketPath, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = net.createConnection({ path: socketPath })
    const timer = setTimeout(() => {
      fail(new AgentError('TIMEOUT', `Timed out after ${timeoutMs}ms writing to dsh-tui injection socket ${socketPath}`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    function cleanup() {
      clearTimeout(timer)
      if (typeof socket.unref === 'function') socket.unref()
    }
    function fail(error) {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }
    function succeed() {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    socket.once('connect', () => {
      socket.end(payload, 'utf8')
    })
    socket.once('finish', succeed)
    socket.once('error', (error) => fail(mapSocketError(error, socketPath)))
    socket.once('close', () => {
      if (!settled) {
        fail(new AgentError('SOCKET_CLOSED', `dsh-tui injection socket closed before the message was written: ${socketPath}`))
      }
    })
  })
}

export function sendToTarget(target, options) {
  const submit = options.submit === undefined ? true : options.submit
  const payload = buildPayload(options.text, submit)
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs
  return writePayload(target.socketPath, payload, timeoutMs)
}
