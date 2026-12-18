import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const LOG_PATTERN = /^session\.v(\d+)\.jsonl(\.zstd)?$/

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function findSessionLog(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) return null
  const base = path.join(dshHome(), 'sessions')
  let projects
  try {
    projects = fs.readdirSync(base, { withFileTypes: true })
  } catch {
    return null
  }
  let best = null
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const directory = path.join(base, project.name, sessionId)
    let files
    try {
      files = fs.readdirSync(directory)
    } catch {
      continue
    }
    for (const file of files) {
      const match = LOG_PATTERN.exec(file)
      if (!match) continue
      const version = Number(match[1])
      let mtime = 0
      try {
        mtime = fs.statSync(path.join(directory, file)).mtimeMs
      } catch {}
      if (
        best === null ||
        version > best.version ||
        (version === best.version && mtime > best.mtime)
      ) {
        best = { path: path.join(directory, file), version, mtime }
      }
    }
  }
  return best ? best.path : null
}

export function readSessionEvents(sessionId) {
  const file = findSessionLog(sessionId)
  if (file === null) return null
  const buffer = fs.readFileSync(file)
  let text
  if (file.endsWith('.zstd')) {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error('This Node.js runtime cannot decompress zstd session logs')
    }
    text = zlib.zstdDecompressSync(buffer).toString('utf8')
  } else {
    text = buffer.toString('utf8')
  }
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const event = JSON.parse(line)
      if (event !== null && typeof event === 'object' && !Array.isArray(event)) events.push(event)
    } catch {
      // A log may be observed mid-write; ignore an incomplete trailing line.
    }
  }
  return events
}

export function readSessionEventsSafe(sessionId) {
  try {
    return readSessionEvents(sessionId)
  } catch {
    return null
  }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

export function userMessageText(event) {
  if (event === null || typeof event !== 'object' || event.type !== 'user/message') return ''
  const data = event.data
  if (data === null || typeof data !== 'object') return ''
  if (data.message !== undefined) return contentText(data.message.content)
  return contentText(data.content)
}

function assistantMessageText(event) {
  if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') return ''
  const content = event.data && event.data.message && event.data.message.content
  return contentText(content)
}

function isUserSource(event) {
  const source = event && event.data && event.data.source
  return source !== null && typeof source === 'object' && source.kind === 'user'
}

function completionFromEvent(event) {
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  const reason = data.reason && typeof data.reason === 'object' ? data.reason : { kind: 'unknown' }
  return {
    kind: typeof reason.kind === 'string' ? reason.kind : 'unknown',
    reason,
    turn: typeof data.turn === 'number' ? data.turn : null,
    completed_at: typeof event.time === 'number' ? new Date(event.time).toISOString() : null,
    seq: typeof event.seq === 'number' ? event.seq : null,
  }
}

export function completionStatus(kind) {
  switch (kind) {
    case 'completed':
      return 'completed'
    case 'error':
      return 'failed'
    case 'max-tokens':
      return 'max_tokens'
    case 'aborted':
      return 'aborted'
    case 'blocked':
      return 'blocked'
    case 'interrupted':
      return 'interrupted'
    case 'forked':
      return 'forked'
    default:
      return kind || 'unknown'
  }
}

function lastTurn(events) {
  let value = null
  for (const event of events) {
    if ((event.type === 'turn/start' || event.type === 'turn/end') && event.data && typeof event.data.turn === 'number') {
      value = event.data.turn
    }
  }
  return value
}

export function analyzeSessionEvents(events) {
  let lastTurnStart = null
  let lastTurnEnd = null
  let lastEvent = null
  let lastAssistant = null
  for (const event of events) {
    lastEvent = event
    if (event.type === 'turn/start') lastTurnStart = event
    else if (event.type === 'turn/end') lastTurnEnd = event
    else if (event.type === 'assistant/message' && assistantMessageText(event).trim() !== '') {
      lastAssistant = event
    }
  }
  const lastStartSeq = lastTurnStart && typeof lastTurnStart.seq === 'number' ? lastTurnStart.seq : -1
  const lastEndSeq = lastTurnEnd && typeof lastTurnEnd.seq === 'number' ? lastTurnEnd.seq : -1
  const running = lastTurnStart !== null && (lastTurnEnd === null || lastStartSeq > lastEndSeq)
  const completion = lastTurnEnd === null ? null : completionFromEvent(lastTurnEnd)
  const status = running ? 'running' : lastTurnEnd !== null ? 'idle' : 'unknown'
  return {
    status,
    running,
    turn: lastTurn(events),
    completion,
    response: lastAssistant === null ? null : assistantMessageText(lastAssistant),
    last_event_seq: lastEvent && typeof lastEvent.seq === 'number' ? lastEvent.seq : -1,
    last_activity_at:
      lastEvent && typeof lastEvent.time === 'number' ? new Date(lastEvent.time).toISOString() : null,
  }
}

export function analyzeSession(sessionId) {
  const events = readSessionEventsSafe(sessionId)
  if (events === null) {
    return {
      status: 'unknown',
      running: false,
      turn: null,
      completion: null,
      response: null,
      last_event_seq: -1,
      last_activity_at: null,
    }
  }
  return analyzeSessionEvents(events)
}

export function snapshotSessionBaseline(sessionId) {
  const events = readSessionEventsSafe(sessionId)
  if (events === null || events.length === 0) return { seq: -1, turn: 0 }
  let seq = -1
  let turn = 0
  for (const event of events) {
    if (typeof event.seq === 'number' && event.seq > seq) seq = event.seq
    if ((event.type === 'turn/start' || event.type === 'turn/end') && event.data && typeof event.data.turn === 'number') {
      turn = event.data.turn
    }
  }
  return { seq, turn }
}

function responseForTurn(events, end, afterSeq) {
  const endSeq = typeof end.seq === 'number' ? end.seq : Number.MAX_SAFE_INTEGER
  const endTurn = end.data && typeof end.data.turn === 'number' ? end.data.turn : null
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.type !== 'assistant/message') continue
    if (typeof event.seq === 'number' && (event.seq <= afterSeq || event.seq >= endSeq)) continue
    if (endTurn !== null && event.data && typeof event.data.turn === 'number' && event.data.turn !== endTurn) continue
    const text = assistantMessageText(event)
    if (text.trim() !== '') return text
  }
  return null
}

/**
 * Wait until the session completes a turn that answers the injected message.
 * Returns a status object; never throws for an unreadable or missing log, so
 * callers can report pending/unknown/offline instead.
 */
export async function waitForSessionCompletion({
  sessionId,
  text,
  baseline,
  sentAt,
  timeoutMs,
  isLive,
}) {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  const baselineSeq = baseline && typeof baseline.seq === 'number' ? baseline.seq : -1
  const expectedText = typeof text === 'string' && text.trim() !== '' ? text : null
  let lastState = {
    status: 'pending',
    completed: false,
    timed_out: false,
    response: null,
    completion: null,
  }
  const liveness = () => {
    if (typeof isLive !== 'function') return true
    try {
      return Boolean(isLive())
    } catch {
      return true
    }
  }

  for (;;) {
    const events = readSessionEventsSafe(sessionId)
    if (events !== null) {
      if (expectedText !== null) {
        let userEvent = null
        for (const event of events) {
          if (typeof event.seq !== 'number' || event.seq <= baselineSeq) continue
          if (event.type !== 'user/message' || !isUserSource(event)) continue
          if (
            baselineSeq < 0 &&
            typeof sentAt === 'number' &&
            typeof event.time === 'number' &&
            event.time < sentAt
          ) {
            continue
          }
          if (userMessageText(event).includes(expectedText)) {
            userEvent = event
            break
          }
        }
        if (userEvent !== null) {
          const endEvent = events.find(
            (event) =>
              typeof event.seq === 'number' &&
              event.seq > userEvent.seq &&
              event.type === 'turn/end',
          )
          if (endEvent !== undefined) {
            const completion = completionFromEvent(endEvent)
            return {
              status: completionStatus(completion.kind),
              completed: true,
              timed_out: false,
              response: responseForTurn(events, endEvent, userEvent.seq),
              completion,
              matched_user_seq: userEvent.seq,
            }
          }
          lastState = {
            status: 'running',
            completed: false,
            timed_out: false,
            response: null,
            completion: null,
            matched_user_seq: userEvent.seq,
          }
        } else if (!liveness()) {
          return {
            status: 'offline',
            completed: false,
            timed_out: false,
            response: null,
            completion: null,
          }
        } else {
          lastState = {
            status: 'pending',
            completed: false,
            timed_out: false,
            response: null,
            completion: null,
          }
        }
      } else {
        const endEvent = events.find(
          (event) =>
            typeof event.seq === 'number' &&
            event.seq > baselineSeq &&
            event.type === 'turn/end' &&
            (typeof sentAt !== 'number' || typeof event.time !== 'number' || event.time >= sentAt),
        )
        if (endEvent !== undefined) {
          const completion = completionFromEvent(endEvent)
          return {
            status: completionStatus(completion.kind),
            completed: true,
            timed_out: false,
            response: responseForTurn(events, endEvent, baselineSeq),
            completion,
          }
        }
        if (!liveness()) {
          return {
            status: 'offline',
            completed: false,
            timed_out: false,
            response: null,
            completion: null,
          }
        }
        lastState = {
          status: 'running',
          completed: false,
          timed_out: false,
          response: null,
          completion: null,
        }
      }
    } else if (!liveness()) {
      return {
        status: 'offline',
        completed: false,
        timed_out: false,
        response: null,
        completion: null,
      }
    } else {
      lastState =
        lastState.matched_user_seq === undefined
          ? {
              status: 'pending',
              completed: false,
              timed_out: false,
              response: null,
              completion: null,
            }
          : { ...lastState, timed_out: false }
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return { ...lastState, timed_out: true }
    }
    await sleep(Math.min(150, remaining))
  }
}
