import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AgentError,
  DEFAULT_TIMEOUT_MS,
  MAX_TEXT_BYTES,
  isPidAlive,
  listSessions,
  normalizePath,
  publicSession,
  resolveTarget,
  sendToTarget,
} from './channel.js'
import {
  analyzeSession,
  snapshotSessionBaseline,
  waitForSessionCompletion,
} from './session-status.js'

export const DEFAULT_WAIT_MS = 30000
export const MAX_WAIT_MS = 600000
export const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function iso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`
}

export function hubDir() {
  return (
    process.env.AGENT_POSTBOX_HUB_DIR ||
    process.env.DSH_TUI_HUB_DIR ||
    path.join(os.homedir(), '.agent-postbox')
  )
}

function agentsDir() {
  return path.join(hubDir(), 'agents')
}

function mailboxesDir() {
  return path.join(hubDir(), 'mailboxes')
}

function requestsDir() {
  return path.join(hubDir(), 'requests')
}

function idempotencyDir() {
  return path.join(hubDir(), 'idempotency')
}

function ensureHub() {
  for (const directory of [hubDir(), agentsDir(), mailboxesDir(), requestsDir(), idempotencyDir()]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {}
  return null
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temporary, file)
}

export function validateAgentName(name) {
  if (typeof name !== 'string' || !AGENT_NAME_PATTERN.test(name)) {
    throw new AgentError(
      'INVALID_ARGUMENT',
      'agent name must be 1-64 characters, start with a letter or digit, and contain only letters, digits, ".", "_", or "-"',
    )
  }
  return name
}

export function validateKind(kind) {
  if (typeof kind !== 'string' || !AGENT_NAME_PATTERN.test(kind)) {
    throw new AgentError(
      'INVALID_ARGUMENT',
      'agent kind must be 1-64 characters, start with a letter or digit, and contain only letters, digits, ".", "_", or "-"',
    )
  }
  return kind
}

function validateRole(role) {
  if (role === undefined || role === null) return null
  if (typeof role !== 'string' || !AGENT_NAME_PATTERN.test(role)) {
    throw new AgentError(
      'INVALID_ARGUMENT',
      'role must be 1-64 characters, start with a letter or digit, and contain only letters, digits, ".", "_", or "-"',
    )
  }
  return role
}

const CAPABILITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/

function validateCapabilities(capabilities) {
  if (capabilities === undefined || capabilities === null) return []
  if (!Array.isArray(capabilities) || capabilities.length > 32) {
    throw new AgentError('INVALID_ARGUMENT', 'capabilities must be an array of at most 32 strings')
  }
  const result = []
  for (const capability of capabilities) {
    if (typeof capability !== 'string' || !CAPABILITY_PATTERN.test(capability)) {
      throw new AgentError('INVALID_ARGUMENT', `Invalid capability: ${String(capability)}`)
    }
    if (!result.includes(capability)) result.push(capability)
  }
  return result
}

function validateState(state) {
  if (state === undefined || state === null) return null
  if (typeof state !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(state)) {
    throw new AgentError(
      'INVALID_ARGUMENT',
      'state must be 1-32 lowercase letters, digits, "_" or "-" (for example idle, working, blocked, listening)',
    )
  }
  return state
}

function validateSessionId(sessionId) {
  if (sessionId === undefined || sessionId === null) return null
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId)) {
    throw new AgentError('INVALID_ARGUMENT', 'session_id must be a non-empty session identifier')
  }
  return sessionId
}

function validateIdempotencyKey(key) {
  if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
    throw new AgentError('INVALID_ARGUMENT', 'idempotency_key must be a non-empty string up to 200 characters')
  }
  return key
}

export function validateLimit(limit) {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AgentError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 100')
  }
  return limit
}

export function validateTtlMs(ttlMs) {
  if (ttlMs === undefined || ttlMs === null) return null
  if (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
    throw new AgentError('INVALID_ARGUMENT', `ttl_ms must be an integer between 1 and ${MAX_TTL_MS}`)
  }
  return ttlMs
}

export function detectHarnessIdentity(env = process.env) {
  const candidates = [
    ['CLAUDE_CODE_SESSION_ID', 'claude-code', 'claude'],
    ['CODEX_THREAD_ID', 'codex', 'codex'],
    ['PI_SESSION_ID', 'pi', 'pi'],
    ['ANTIGRAVITY_CONVERSATION_ID', 'antigravity', 'antigravity'],
    ['OPENCODE_SESSION_ID', 'opencode', 'opencode'],
    ['OPENCODE_SESSION', 'opencode', 'opencode'],
    ['DSH_SESSION_ID', 'dsh-tui', 'dsh-tui'],
  ]
  for (const [variable, kind, prefix] of candidates) {
    const value = env[variable]
    if (typeof value !== 'string' || value.trim() === '') continue
    let sessionId
    try {
      sessionId = validateSessionId(value.trim())
    } catch {
      continue
    }
    const suffix = sessionId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || `${process.pid}`
    return {
      kind,
      prefix,
      sessionId,
      name: `${prefix}-${suffix}`,
      variable,
    }
  }
  return null
}

export function validateText(text) {
  if (typeof text !== 'string') {
    throw new AgentError('INVALID_ARGUMENT', 'Message text must be a string')
  }
  if (text.trim() === '') {
    throw new AgentError('INVALID_ARGUMENT', 'Message text must contain non-whitespace characters')
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new AgentError('INVALID_ARGUMENT', 'Message text exceeds the 1 MiB limit')
  }
  return text
}

export function validateWaitMs(value, label = 'timeout_ms') {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_WAIT_MS) {
    throw new AgentError('INVALID_ARGUMENT', `${label} must be an integer between 0 and ${MAX_WAIT_MS}`)
  }
  return value
}

function validateMessageId(id) {
  if (typeof id !== 'string' || id === '' || !ID_PATTERN.test(id)) {
    throw new AgentError('INVALID_ARGUMENT', 'message_id must be a message id')
  }
  return id
}

function agentFile(agentId) {
  return path.join(agentsDir(), `${agentId}.json`)
}

function mailboxMessageFile(agentId, messageId) {
  return path.join(mailboxesDir(), agentId, `${messageId}.json`)
}

function requestFile(messageId) {
  return path.join(requestsDir(), `${messageId}.json`)
}

function messageExpired(record, now = Date.now()) {
  return typeof record.expiresAt === 'number' && record.expiresAt <= now
}

function idempotencyFile(from, key) {
  const hash = crypto.createHash('sha256').update(`${from}\0${key}`).digest('hex')
  return path.join(idempotencyDir(), `${hash}.json`)
}

function readAgentRecord(agentId) {
  if (typeof agentId !== 'string' || !AGENT_NAME_PATTERN.test(agentId)) return null
  const record = readJson(agentFile(agentId))
  if (record === null) return null
  if (record.agentId !== agentId || typeof record.kind !== 'string') return null
  return record
}

function agentRecordLive(record) {
  if (record === null || record.offlineAt !== undefined) return false
  return typeof record.pid === 'number' && isPidAlive(record.pid)
}

function listMailboxRaw(agentId) {
  if (typeof agentId !== 'string' || !AGENT_NAME_PATTERN.test(agentId)) return []
  let files
  try {
    files = fs.readdirSync(path.join(mailboxesDir(), agentId))
  } catch {
    return []
  }
  const messages = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const record = readJson(path.join(mailboxesDir(), agentId, file))
    if (record === null) continue
    if (typeof record.id !== 'string' || typeof record.from !== 'string' || typeof record.to !== 'string') continue
    if (typeof record.text !== 'string' || typeof record.sentAt !== 'number') continue
    if (record.to !== agentId) continue
    if (messageExpired(record)) continue
    messages.push(record)
  }
  return messages
}

function countUnread(agentId) {
  return listMailboxRaw(agentId).filter((record) => record.readAt === undefined || record.readAt === null).length
}

export function publicHubAgent(record) {
  if (record === null) return null
  const live = agentRecordLive(record)
  return {
    agent_id: record.agentId,
    name: record.agentId,
    kind: record.kind,
    transport: 'mailbox',
    cwd: record.cwd ?? null,
    pid: typeof record.pid === 'number' ? record.pid : null,
    live,
    status: live ? 'online' : 'offline',
    role: record.role ?? null,
    capabilities: Array.isArray(record.capabilities) ? record.capabilities : [],
    agent_state: record.state ?? null,
    session_id: record.sessionId ?? null,
    started_at: iso(record.startedAt),
    registered_at: iso(record.registeredAt),
    last_seen: iso(record.lastSeen ?? record.registeredAt ?? record.startedAt),
    offline_at: iso(record.offlineAt),
    unread_count: countUnread(record.agentId),
  }
}

export function publicMessage(record) {
  return {
    message_id: record.id,
    conversation_id: record.conversationId ?? null,
    from: record.from,
    to: record.to,
    message: record.text,
    sent_at: iso(record.sentAt),
    reply_to: record.replyTo ?? null,
    read_at: iso(record.readAt),
    expires_at: iso(record.expiresAt),
    expired: messageExpired(record),
  }
}

export function registerAgent({
  name,
  kind = 'mcp',
  cwd = process.cwd(),
  pid = process.pid,
  role,
  capabilities,
  state,
  sessionId,
}) {
  validateAgentName(name)
  validateKind(kind)
  const nextRole = validateRole(role)
  const nextCapabilities = validateCapabilities(capabilities)
  const nextState = validateState(state)
  const nextSessionId = validateSessionId(sessionId)
  ensureHub()
  const file = agentFile(name)
  const existing = readJson(file)
  if (existing !== null && agentRecordLive(existing) && existing.pid !== pid) {
    throw new AgentError(
      'AGENT_NAME_TAKEN',
      `Agent name "${name}" is already registered by live pid ${existing.pid}`,
    )
  }
  const now = Date.now()
  const existingLive = existing !== null && agentRecordLive(existing)
  const reuseStart = existingLive && existing.pid === pid && existing.agentId === name && typeof existing.startedAt === 'number'
  const record = {
    protocol: 1,
    agentId: name,
    kind,
    cwd: normalizePath(cwd),
    pid,
    role: nextRole ?? existing?.role ?? null,
    capabilities:
      capabilities === undefined ? (Array.isArray(existing?.capabilities) ? existing.capabilities : []) : nextCapabilities,
    state: nextState ?? (existingLive ? existing.state : null) ?? 'idle',
    sessionId: nextSessionId ?? existing?.sessionId ?? null,
    startedAt: reuseStart ? existing.startedAt : now,
    registeredAt: now,
    lastSeen: now,
    offlineAt: undefined,
  }
  writeJsonAtomic(file, record)
  return publicHubAgent(record)
}

export function unregisterAgent({ name, pid = process.pid }) {
  if (typeof name !== 'string' || !AGENT_NAME_PATTERN.test(name)) return
  const record = readAgentRecord(name)
  if (record === null || record.offlineAt !== undefined || record.pid !== pid) return
  try {
    writeJsonAtomic(agentFile(name), {
      ...record,
      pid: null,
      state: 'offline',
      offlineAt: Date.now(),
    })
  } catch {}
}

export function listHubAgents(options = {}) {
  const includeStale = options.includeStale === true
  let files
  try {
    files = fs.readdirSync(agentsDir())
  } catch {
    return []
  }
  const agents = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const filePath = path.join(agentsDir(), file)
    const record = readJson(filePath)
    if (record === null || typeof record.agentId !== 'string') continue
    const live = agentRecordLive(record)
    if (!live && !includeStale) continue
    if (options.kind !== undefined && record.kind !== options.kind) continue
    if (options.cwd !== undefined && normalizePath(record.cwd ?? '') !== normalizePath(options.cwd)) continue
    agents.push(publicHubAgent(record))
  }
  return agents.sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1
    const at = a.started_at ?? ''
    const bt = b.started_at ?? ''
    if (at !== bt) return at < bt ? 1 : -1
    return a.agent_id.localeCompare(b.agent_id)
  })
}

function offlineAnalysis() {
  return {
    status: 'offline',
    running: false,
    turn: null,
    completion: null,
    response: null,
    last_event_seq: -1,
    last_activity_at: null,
  }
}

function publicSessionAgent(session, includeDetail = false, precomputed = null) {
  const analysis = precomputed ?? (session.live ? analyzeSession(session.sessionId) : offlineAnalysis())
  const entry = {
    agent_id: session.sessionId,
    name: session.sessionId,
    kind: 'dsh-tui',
    transport: 'dsh-tui-inject',
    cwd: session.cwd,
    pid: session.pid,
    live: session.live,
    status: session.live ? analysis.status : 'offline',
    session_id: session.sessionId,
    socket_path: session.socketPath,
    started_at: iso(session.startedAt),
    registered_at: null,
    last_seen: analysis.last_activity_at ?? iso(session.startedAt),
    turn: analysis.turn ?? null,
    completion: analysis.completion ?? null,
  }
  if (includeDetail) entry.response = analysis.response ?? null
  return { entry, analysis }
}

export function listAgents(options = {}) {
  const includeStale = options.includeStale === true
  let agents = []
  if (options.kind === undefined || options.kind !== 'dsh-tui') {
    agents = agents.concat(
      listHubAgents({
        includeStale,
        ...(options.kind === undefined ? {} : { kind: options.kind }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      }),
    )
  } else {
    agents = agents.concat(
      listHubAgents({
        includeStale,
        kind: 'dsh-tui',
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      }),
    )
  }
  if (options.kind === undefined || options.kind === 'dsh-tui') {
    const sessions = listSessions({
      includeStale,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    })
    for (const session of sessions) {
      agents.push(publicSessionAgent(session, false).entry)
    }
  }
  return agents.sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1
    const at = a.started_at ?? ''
    const bt = b.started_at ?? ''
    if (at !== bt) return at < bt ? 1 : -1
    return a.agent_id.localeCompare(b.agent_id)
  })
}

export function resolveAgentTarget(to) {
  if (typeof to !== 'string' || to === '') {
    throw new AgentError('INVALID_ARGUMENT', 'to must be an agent id or dsh-tui session id')
  }
  const hubRecord = readAgentRecord(to)
  if (hubRecord !== null) {
    return { kind: 'agent', agent: publicHubAgent(hubRecord), record: hubRecord }
  }
  let session = null
  try {
    session = resolveTarget({ sessionId: to })
  } catch (error) {
    if (error instanceof AgentError && error.code === 'AMBIGUOUS_SESSION') throw error
  }
  if (session !== null) {
    const { entry } = publicSessionAgent(session, false)
    return { kind: 'dsh-tui', session, agent: entry }
  }
  const agents = listAgents({}).map((agent) => ({
    agent_id: agent.agent_id,
    kind: agent.kind,
    cwd: agent.cwd,
    live: agent.live,
  }))
  throw new AgentError('AGENT_NOT_FOUND', `No known agent or dsh-tui session matches: ${to}`, { agents })
}

function readRequestRecord(messageId) {
  if (typeof messageId !== 'string' || !ID_PATTERN.test(messageId)) return null
  const record = readJson(requestFile(messageId))
  if (record === null || record.id !== messageId || typeof record.to !== 'string') return null
  return record
}

function writeRequestRecord(record) {
  writeJsonAtomic(requestFile(record.id), record)
}

export function sendAgentMessage({ from, to, text, replyTo, status = 'queued', ttlMs }) {
  validateAgentName(from)
  validateAgentName(to)
  validateText(text)
  const validatedTtl = validateTtlMs(ttlMs)
  if (from === to) {
    throw new AgentError('INVALID_ARGUMENT', 'Cannot send a message to the same agent')
  }
  let parent = null
  if (replyTo !== undefined) {
    validateMessageId(replyTo)
    parent = readRequestRecord(replyTo)
    if (parent === null) {
      throw new AgentError('MESSAGE_NOT_FOUND', `No message recorded with id: ${replyTo}`)
    }
  }
  ensureHub()
  const now = Date.now()
  const id = newId('msg')
  const conversationId = parent !== null ? parent.conversationId : newId('conv')
  const expiresAt = validatedTtl === null ? null : now + validatedTtl
  const message = {
    id,
    conversationId,
    from,
    to,
    text,
    sentAt: now,
    replyTo: replyTo ?? null,
    readAt: null,
    expiresAt,
  }
  const receipt = {
    ok: true,
    message_id: id,
    conversation_id: conversationId,
    from,
    to,
    target_kind: 'agent',
    transport: 'mailbox',
    status,
    sent_at: iso(now),
    reply_to: replyTo ?? null,
    expires_at: iso(expiresAt),
  }
  writeRequestRecord({
    id,
    conversationId,
    from,
    to,
    targetKind: 'agent',
    transport: 'mailbox',
    sentAt: now,
    sentAtMs: now,
    replyTo: replyTo ?? null,
    expiresAt,
    text,
    receipt,
  })
  writeJsonAtomic(mailboxMessageFile(to, id), message)
  return receipt
}

async function sendViaDshTui({
  from,
  text,
  submit = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  selector,
  replyTo,
  selfSessionId,
}) {
  validateAgentName(from)
  if (text !== undefined) validateText(text)
  let parent = null
  if (replyTo !== undefined) {
    validateMessageId(replyTo)
    parent = readRequestRecord(replyTo)
    if (parent === null) {
      throw new AgentError('MESSAGE_NOT_FOUND', `No message recorded with id: ${replyTo}`)
    }
  }
  const target = resolveTarget(selector)
  if (selfSessionId !== undefined && target.sessionId === selfSessionId) {
    throw new AgentError(
      'INVALID_ARGUMENT',
      'Refusing to use the current dsh-tui session as the default target; pass to, session_id, pid, or cwd explicitly',
    )
  }
  const sentAt = Date.now()
  const baseline = snapshotSessionBaseline(target.sessionId)
  const id = newId('msg')
  const conversationId = parent !== null ? parent.conversationId : newId('conv')
  const receipt = {
    ok: true,
    message_id: id,
    conversation_id: conversationId,
    from,
    to: target.sessionId,
    target_kind: 'dsh-tui',
    transport: 'dsh-tui-inject',
    status: 'injected',
    sent_at: iso(sentAt),
    appended: text !== undefined,
    submitted: submit,
    session: publicSession(target),
    reply_to: replyTo ?? null,
  }
  await sendToTarget(target, { text, submit, timeoutMs })
  writeRequestRecord({
    id,
    conversationId,
    from,
    to: target.sessionId,
    targetKind: 'dsh-tui',
    transport: 'dsh-tui-inject',
    sessionId: target.sessionId,
    sentAt,
    sentAtMs: sentAt,
    baseline,
    text: text === undefined ? null : text,
    submit,
    replyTo: replyTo ?? null,
    receipt,
  })
  return receipt
}

function lookupIdempotency(from, key) {
  const record = readJson(idempotencyFile(from, key))
  if (record === null || record.from !== from || record.key !== key) return null
  if (record.receipt === null || typeof record.receipt !== 'object') return null
  return record
}

function storeIdempotency(from, key, fingerprint, receipt) {
  writeJsonAtomic(idempotencyFile(from, key), {
    from,
    key,
    fingerprint,
    message_id: receipt.message_id,
    receipt,
  })
}

async function wakeDshTuiSession({ sessionId, from, messageId }) {
  const session = listSessions().find((entry) => entry.sessionId === sessionId)
  if (session === undefined) {
    return {
      attempted: true,
      delivered: false,
      reason: 'session_not_live',
      session_id: sessionId,
    }
  }
  const wakeText = `[mcp-agent-postbox] New message from ${from} (message_id: ${messageId}). Call receive_messages to read it, then reply({message_id: "${messageId}", message: "..."}).`
  try {
    await sendToTarget(session, { text: wakeText, submit: true })
    return {
      attempted: true,
      delivered: true,
      session_id: sessionId,
      session: publicSession(session),
    }
  } catch (error) {
    return {
      attempted: true,
      delivered: false,
      reason: error instanceof AgentError ? error.code : 'WAKE_FAILED',
      message: error instanceof Error ? error.message : String(error),
      session_id: sessionId,
    }
  }
}

export async function dispatchSend({
  from = 'cli',
  to,
  text,
  submit = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sessionId,
  pid,
  cwd,
  replyTo,
  idempotencyKey,
  wake = false,
  ttlMs,
}) {
  validateAgentName(from)
  if (typeof wake !== 'boolean') {
    throw new AgentError('INVALID_ARGUMENT', 'wake must be a boolean')
  }
  const validatedTtl = validateTtlMs(ttlMs)
  if (idempotencyKey !== undefined) {
    validateIdempotencyKey(idempotencyKey)
    const fingerprint = JSON.stringify({
      to: to ?? null,
      text: text ?? null,
      submit,
      sessionId: sessionId ?? null,
      pid: pid ?? null,
      cwd: cwd ?? null,
      replyTo: replyTo ?? null,
      wake,
      ttlMs: validatedTtl,
    })
    const existing = lookupIdempotency(from, idempotencyKey)
    if (existing !== null) {
      if (existing.fingerprint !== fingerprint) {
        throw new AgentError(
          'INVALID_ARGUMENT',
          'idempotency_key was already used with different arguments',
        )
      }
      return { ...existing.receipt, duplicate: true }
    }
    return await dispatchSendWithIdempotency({
      from,
      to,
      text,
      submit,
      timeoutMs,
      sessionId,
      pid,
      cwd,
      replyTo,
      idempotencyKey,
      wake,
      ttlMs: validatedTtl ?? undefined,
      fingerprint,
    })
  }
  return await dispatchSendInner({
    from,
    to,
    text,
    submit,
    timeoutMs,
    sessionId,
    pid,
    cwd,
    replyTo,
    wake,
    ttlMs: validatedTtl ?? undefined,
  })
}

async function dispatchSendWithIdempotency(args) {
  const receipt = await dispatchSendInner(args)
  storeIdempotency(args.from, args.idempotencyKey, args.fingerprint, receipt)
  return receipt
}

async function dispatchSendInner({
  from,
  to,
  text,
  submit,
  timeoutMs,
  sessionId,
  pid,
  cwd,
  replyTo,
  wake,
  ttlMs,
}) {
  const selectors = []
  if (to !== undefined) selectors.push('to')
  if (sessionId !== undefined) selectors.push('session_id')
  if (pid !== undefined) selectors.push('pid')
  if (cwd !== undefined) selectors.push('cwd')
  if (selectors.length > 1) {
    throw new AgentError('INVALID_ARGUMENT', `Specify only one of ${selectors.join(', ')}`)
  }
  if (to !== undefined) {
    const resolved = resolveAgentTarget(to)
    if (resolved.kind === 'agent') {
      if (text === undefined) {
        throw new AgentError('INVALID_ARGUMENT', 'message is required when sending to an agent')
      }
      const receipt = sendAgentMessage({
        from,
        to: resolved.agent.agent_id,
        text,
        replyTo,
        status: resolved.agent.live ? 'queued' : 'queued_offline',
        ttlMs,
      })
      receipt.target_live = resolved.agent.live
      if (wake) {
        const targetSessionId = resolved.record?.sessionId ?? null
        receipt.wake =
          targetSessionId === null
            ? { attempted: true, delivered: false, reason: 'no_session_id' }
            : await wakeDshTuiSession({
                sessionId: targetSessionId,
                from,
                messageId: receipt.message_id,
              })
      }
      return receipt
    }
    if (ttlMs !== undefined) {
      throw new AgentError('INVALID_ARGUMENT', 'ttl_ms is only supported for agent targets')
    }
    const receipt = await sendViaDshTui({
      from,
      text,
      submit,
      timeoutMs,
      selector: { sessionId: resolved.agent.agent_id },
      replyTo,
    })
    return receipt
  }
  if (ttlMs !== undefined) {
    throw new AgentError('INVALID_ARGUMENT', 'ttl_ms is only supported for agent targets')
  }
  const receipt = await sendViaDshTui({
    from,
    text,
    submit,
    timeoutMs,
    selector: { sessionId, pid, cwd },
    replyTo,
    selfSessionId:
      to === undefined && sessionId === undefined && pid === undefined && cwd === undefined
        ? process.env.DSH_SESSION_ID
        : undefined,
  })
  return receipt
}

export async function broadcastMessage({
  from,
  text,
  kind,
  cwd,
  includeOffline = false,
  wake = false,
  ttlMs,
}) {
  validateAgentName(from)
  validateText(text)
  const validatedTtl = validateTtlMs(ttlMs)
  if (kind !== undefined) validateKind(kind)
  if (typeof includeOffline !== 'boolean') {
    throw new AgentError('INVALID_ARGUMENT', 'include_offline must be a boolean')
  }
  if (typeof wake !== 'boolean') {
    throw new AgentError('INVALID_ARGUMENT', 'wake must be a boolean')
  }
  const targets = listHubAgents({
    includeStale: includeOffline,
    ...(kind === undefined ? {} : { kind }),
    ...(cwd === undefined ? {} : { cwd }),
  }).filter((agent) => agent.agent_id !== from)
  const results = []
  for (const target of targets) {
    const receipt = sendAgentMessage({
      from,
      to: target.agent_id,
      text,
      status: target.live ? 'queued' : 'queued_offline',
      ttlMs: validatedTtl ?? undefined,
    })
    const entry = {
      agent_id: target.agent_id,
      kind: target.kind,
      live: target.live,
      message_id: receipt.message_id,
      status: receipt.status,
    }
    if (wake) {
      const record = readAgentRecord(target.agent_id)
      const targetSessionId = record?.sessionId ?? null
      entry.wake =
        targetSessionId === null
          ? { attempted: true, delivered: false, reason: 'no_session_id' }
          : await wakeDshTuiSession({
              sessionId: targetSessionId,
              from,
              messageId: receipt.message_id,
            })
    }
    results.push(entry)
  }
  return {
    ok: true,
    from,
    sent_count: results.length,
    target_count: results.length,
    targets: results,
  }
}

export function listMessages({ agentId, withAgent, conversationId, limit = 20 } = {}) {
  validateLimit(limit)
  if (agentId !== undefined) validateAgentName(agentId)
  if (withAgent !== undefined) validateAgentName(withAgent)
  if (conversationId !== undefined && (typeof conversationId !== 'string' || conversationId === '')) {
    throw new AgentError('INVALID_ARGUMENT', 'conversation_id must be a non-empty string')
  }
  let files
  try {
    files = fs.readdirSync(requestsDir())
  } catch {
    return []
  }
  const matches = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const record = readJson(path.join(requestsDir(), file))
    if (record === null || typeof record.id !== 'string' || typeof record.from !== 'string') continue
    if (typeof record.to !== 'string' || typeof record.sentAt !== 'number') continue
    if (agentId !== undefined && record.from !== agentId && record.to !== agentId) continue
    if (withAgent !== undefined) {
      if (agentId !== undefined) {
        if (
          !(
            (record.from === agentId && record.to === withAgent) ||
            (record.from === withAgent && record.to === agentId)
          )
        ) {
          continue
        }
      } else if (record.from !== withAgent && record.to !== withAgent) {
        continue
      }
    }
    if (conversationId !== undefined && record.conversationId !== conversationId) continue
    let readAt = null
    if (record.targetKind === 'agent') {
      const message = readJson(mailboxMessageFile(record.to, record.id))
      if (message !== null && typeof message.readAt === 'number') readAt = message.readAt
    }
    matches.push({
      message_id: record.id,
      conversation_id: record.conversationId ?? null,
      from: record.from,
      to: record.to,
      message: typeof record.text === 'string' ? record.text : null,
      sent_at: iso(record.sentAtMs ?? record.sentAt),
      reply_to: record.replyTo ?? null,
      target_kind: record.targetKind ?? null,
      transport: record.transport ?? null,
      ...(record.sessionId === undefined ? {} : { session_id: record.sessionId }),
      read_at: iso(readAt),
      expires_at: iso(record.expiresAt),
      expired: typeof record.expiresAt === 'number' && record.expiresAt <= Date.now(),
      _sentAt: record.sentAtMs ?? record.sentAt,
    })
  }
  matches.sort((a, b) => b._sentAt - a._sentAt || b.message_id.localeCompare(a.message_id))
  return matches.slice(0, limit).map(({ _sentAt, ...message }) => message)
}

export async function receiveMessages({
  agentId,
  waitMs = 0,
  limit = 20,
  peek = false,
}) {
  validateAgentName(agentId)
  validateWaitMs(waitMs, 'wait_ms')
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AgentError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 100')
  }
  if (typeof peek !== 'boolean') {
    throw new AgentError('INVALID_ARGUMENT', 'peek must be a boolean')
  }
  const deadline = Date.now() + waitMs
  for (;;) {
    const unread = listMailboxRaw(agentId)
      .filter((record) => record.readAt === undefined || record.readAt === null)
      .sort((a, b) => a.sentAt - b.sentAt || a.id.localeCompare(b.id))
      .slice(0, limit)
    if (unread.length > 0) {
      if (!peek) {
        const now = Date.now()
        for (const record of unread) {
          record.readAt = now
          try {
            writeJsonAtomic(mailboxMessageFile(agentId, record.id), record)
          } catch {}
        }
      }
      return {
        ok: true,
        agent_id: agentId,
        messages: unread.map(publicMessage),
        timed_out: false,
      }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return { ok: true, agent_id: agentId, messages: [], timed_out: waitMs > 0 }
    }
    await sleep(Math.min(100, remaining))
  }
}

export async function replyToMessage({ from, messageId, message }) {
  validateAgentName(from)
  validateMessageId(messageId)
  validateText(message)
  const parent = readRequestRecord(messageId)
  if (parent === null) {
    throw new AgentError('MESSAGE_NOT_FOUND', `No message recorded with id: ${messageId}`)
  }
  if (parent.to !== from) {
    throw new AgentError('INVALID_ARGUMENT', `Message ${messageId} was not addressed to ${from}`)
  }
  return sendAgentMessage({ from, to: parent.from, text: message, replyTo: messageId })
}

function findReplyMessage(agentId, messageId) {
  const replies = listMailboxRaw(agentId)
    .filter((record) => record.replyTo === messageId)
    .sort((a, b) => a.sentAt - b.sentAt || a.id.localeCompare(b.id))
  return replies.length === 0 ? null : replies[replies.length - 1]
}

function markMessageRead(agentId, record) {
  if (record.readAt !== undefined && record.readAt !== null) return record
  const updated = { ...record, readAt: Date.now() }
  try {
    writeJsonAtomic(mailboxMessageFile(agentId, record.id), updated)
  } catch {}
  return updated
}

function targetSummaryForRequest(request) {
  if (request.targetKind === 'agent') {
    const record = readAgentRecord(request.to)
    if (record !== null) return publicHubAgent(record)
    return {
      agent_id: request.to,
      name: request.to,
      kind: 'unknown',
      transport: 'mailbox',
      live: false,
      status: 'offline',
    }
  }
  const sessions = listSessions({ includeStale: true })
  const session = sessions.find((entry) => entry.sessionId === request.to)
  if (session !== undefined) {
    return publicSessionAgent(session, false).entry
  }
  const analysis = analyzeSession(request.to)
  return {
    agent_id: request.to,
    name: request.to,
    kind: 'dsh-tui',
    transport: 'dsh-tui-inject',
    session_id: request.to,
    live: false,
    status: 'offline',
    turn: analysis.turn,
    completion: analysis.completion,
  }
}

function makeResult({
  request,
  target,
  status,
  completed,
  timed_out,
  response,
  completion,
  reply,
  delivery,
}) {
  return {
    ok: true,
    message_id: request.id,
    conversation_id: request.conversationId,
    from: request.from,
    to: request.to,
    target_kind: request.targetKind,
    transport: request.transport,
    status,
    completed,
    timed_out,
    response: response ?? null,
    completion: completion ?? null,
    reply: reply === null || reply === undefined ? null : publicMessage(reply),
    delivery: delivery ?? null,
    target,
    sent_at: iso(request.sentAtMs ?? request.sentAt),
    reply_to: request.replyTo ?? null,
  }
}

async function waitForAgentReply(request, deadline, timeoutMs) {
  for (;;) {
    const found = findReplyMessage(request.from, request.id)
    if (found !== null) {
      const reply = markMessageRead(request.from, found)
      const target = targetSummaryForRequest(request)
      return makeResult({
        request,
        target,
        status: 'completed',
        completed: true,
        timed_out: false,
        response: reply.text,
        completion: {
          kind: 'replied',
          completed_at: iso(reply.sentAt),
          message_id: reply.id,
        },
        reply,
        delivery: { state: 'replied', read_at: iso(reply.readAt) },
      })
    }
    if (typeof request.expiresAt === 'number' && request.expiresAt <= Date.now()) {
      const sent = readJson(mailboxMessageFile(request.to, request.id))
      const readAt = sent !== null && typeof sent.readAt === 'number' ? sent.readAt : null
      return makeResult({
        request,
        target: targetSummaryForRequest(request),
        status: 'expired',
        completed: false,
        timed_out: false,
        response: null,
        completion: null,
        reply: null,
        delivery: { state: 'expired', read_at: iso(readAt) },
      })
    }
    const targetRecord = readAgentRecord(request.to)
    const targetLive = agentRecordLive(targetRecord)
    const sent = readJson(mailboxMessageFile(request.to, request.id))
    const readAt = sent !== null && typeof sent.readAt === 'number' ? sent.readAt : null
    const target = targetSummaryForRequest(request)
    if (!targetLive) {
      return makeResult({
        request,
        target,
        status: 'offline',
        completed: false,
        timed_out: false,
        response: null,
        completion: null,
        reply: null,
        delivery: readAt === null ? { state: 'queued', read_at: null } : { state: 'read', read_at: iso(readAt) },
      })
    }
    const stateStatus = readAt === null ? 'pending' : 'running'
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return makeResult({
        request,
        target,
        status: stateStatus,
        completed: false,
        timed_out: timeoutMs > 0,
        response: null,
        completion: null,
        reply: null,
        delivery: readAt === null ? { state: 'queued', read_at: null } : { state: 'read', read_at: iso(readAt) },
      })
    }
    await sleep(Math.min(100, remaining))
  }
}

async function waitForDshTuiReply(request, deadline, timeoutMs) {
  const isLive = () => listSessions().some((session) => session.sessionId === request.to)
  const result = await waitForSessionCompletion({
    sessionId: request.to,
    text: request.text,
    baseline: request.baseline,
    sentAt: request.sentAtMs ?? request.sentAt,
    timeoutMs: Math.max(0, deadline - Date.now()),
    isLive,
  })
  const target = targetSummaryForRequest(request)
  const delivery =
    result.completed
      ? { state: 'completed', read_at: null }
      : result.matched_user_seq !== undefined
        ? { state: 'accepted', read_at: null }
        : { state: 'injected', read_at: null }
  return makeResult({
    request,
    target,
    status: result.status,
    completed: result.completed,
    timed_out: result.timed_out && timeoutMs > 0,
    response: result.response,
    completion: result.completion,
    reply: null,
    delivery,
  })
}

export async function waitForResponse({ messageId, timeoutMs = DEFAULT_WAIT_MS }) {
  validateMessageId(messageId)
  validateWaitMs(timeoutMs, 'timeout_ms')
  const request = readRequestRecord(messageId)
  if (request === null) {
    throw new AgentError('MESSAGE_NOT_FOUND', `No message recorded with id: ${messageId}`)
  }
  const deadline = Date.now() + timeoutMs
  if (request.targetKind === 'agent') {
    return await waitForAgentReply(request, deadline, timeoutMs)
  }
  if (request.targetKind === 'dsh-tui') {
    return await waitForDshTuiReply(request, deadline, timeoutMs)
  }
  throw new AgentError('INTERNAL_ERROR', `Unknown target kind for message ${messageId}`)
}

function resolveSessionForStatus(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) {
    throw new AgentError('INVALID_ARGUMENT', 'session_id must be a session id or prefix')
  }
  try {
    return resolveTarget({ sessionId })
  } catch (error) {
    if (!(error instanceof AgentError) || error.code !== 'SESSION_NOT_FOUND') throw error
  }
  const stale = listSessions({ includeStale: true }).filter(
    (session) => session.sessionId === sessionId || (sessionId.length >= 4 && session.sessionId.startsWith(sessionId)),
  )
  if (stale.length === 0) {
    throw new AgentError('SESSION_NOT_FOUND', 'No dsh-tui session matches the selector', {
      sessions: listSessions().map(publicSession),
    })
  }
  if (stale.length > 1) {
    throw new AgentError('AMBIGUOUS_SESSION', 'More than one dsh-tui session matches the selector', {
      sessions: stale.map(publicSession),
    })
  }
  return stale[0]
}

export async function getStatus({ agentId, sessionId, messageId } = {}) {
  const provided = []
  if (agentId !== undefined) provided.push('agent_id')
  if (sessionId !== undefined) provided.push('session_id')
  if (messageId !== undefined) provided.push('message_id')
  if (provided.length !== 1) {
    throw new AgentError(
      'INVALID_ARGUMENT',
      provided.length === 0
        ? 'Specify one of agent_id, session_id, or message_id'
        : `Specify only one of ${provided.join(', ')}`,
    )
  }
  if (messageId !== undefined) {
    return await waitForResponse({ messageId, timeoutMs: 0 })
  }
  if (agentId !== undefined) {
    if (typeof agentId !== 'string' || agentId === '') {
      throw new AgentError('INVALID_ARGUMENT', 'agent_id must be a non-empty string')
    }
    const record = readAgentRecord(agentId)
    if (record !== null) {
      const agent = publicHubAgent(record)
      return {
        ok: true,
        agent,
        status: agent.live ? 'online' : 'offline',
        live: agent.live,
        unread_count: agent.unread_count,
      }
    }
    let resolved
    try {
      resolved = resolveAgentTarget(agentId)
    } catch (error) {
      if (error instanceof AgentError && error.code === 'AGENT_NOT_FOUND') {
        throw new AgentError('AGENT_NOT_FOUND', `No agent or dsh-tui session matches: ${agentId}`)
      }
      throw error
    }
    if (resolved.kind === 'agent') {
      const agent = resolved.agent
      return {
        ok: true,
        agent,
        status: agent.status,
        live: agent.live,
        unread_count: agent.unread_count,
      }
    }
    const session = resolved.session
    const { entry, analysis } = publicSessionAgent(session, true)
    return {
      ok: true,
      agent: entry,
      status: entry.status,
      live: session.live,
      completion: analysis.completion,
      response: analysis.response,
      turn: analysis.turn,
      running: analysis.running,
    }
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new AgentError('INVALID_ARGUMENT', 'session_id must be a non-empty string')
  }
  const session = resolveSessionForStatus(sessionId)
  const { entry, analysis } = publicSessionAgent(session, true)
  return {
    ok: true,
    agent: entry,
    status: entry.status,
    live: session.live,
    completion: analysis.completion,
    response: analysis.response,
    turn: analysis.turn,
    running: analysis.running,
  }
}

export function pruneHub({ olderThanMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  if (typeof olderThanMs !== 'number' || !Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new AgentError('INVALID_ARGUMENT', 'olderThanMs must be a non-negative number')
  }
  ensureHub()
  const now = Date.now()
  const cutoff = now - olderThanMs
  const summary = {
    expired_messages: 0,
    messages_removed: 0,
    requests_removed: 0,
    idempotency_removed: 0,
  }
  let mailboxAgents = []
  try {
    mailboxAgents = fs.readdirSync(mailboxesDir(), { withFileTypes: true })
  } catch {}
  for (const entry of mailboxAgents) {
    if (!entry.isDirectory()) continue
    const directory = path.join(mailboxesDir(), entry.name)
    let files = []
    try {
      files = fs.readdirSync(directory)
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      const filePath = path.join(directory, file)
      const record = readJson(filePath)
      if (record !== null && messageExpired(record, now)) {
        fs.rmSync(filePath, { force: true })
        summary.expired_messages++
      } else if (record !== null && typeof record.sentAt === 'number' && record.sentAt < cutoff) {
        fs.rmSync(filePath, { force: true })
        summary.messages_removed++
      }
    }
  }
  let requestFiles = []
  try {
    requestFiles = fs.readdirSync(requestsDir())
  } catch {}
  for (const file of requestFiles) {
    if (!file.endsWith('.json')) continue
    const filePath = path.join(requestsDir(), file)
    const record = readJson(filePath)
    const sentAt = record === null ? null : (record.sentAtMs ?? record.sentAt)
    if (typeof sentAt === 'number' && sentAt < cutoff) {
      fs.rmSync(filePath, { force: true })
      summary.requests_removed++
    }
  }
  let idempotencyFiles = []
  try {
    idempotencyFiles = fs.readdirSync(idempotencyDir())
  } catch {}
  for (const file of idempotencyFiles) {
    if (!file.endsWith('.json')) continue
    const filePath = path.join(idempotencyDir(), file)
    try {
      const stat = fs.statSync(filePath)
      if (stat.mtimeMs < cutoff) {
        fs.rmSync(filePath, { force: true })
        summary.idempotency_removed++
      }
    } catch {}
  }
  return summary
}
