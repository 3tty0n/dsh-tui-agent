import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import {
  analyzeSessionEvents,
  readSessionEvents,
  waitForSessionCompletion,
} from '../src/session-status.js'
import { useInjectFixture } from '../support/helpers.js'

function sessionDir(dshHome, sessionId) {
  return path.join(dshHome, 'sessions', '--project--', sessionId)
}

function userEvent(seq, text, time = 1000) {
  return {
    type: 'user/message',
    seq,
    time,
    data: {
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
      role: 'user',
      id: `user-${seq}`,
    },
  }
}

function assistantEvent(seq, turn, text, time = 1000) {
  const content = []
  if (text !== null) content.push({ type: 'text', text })
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      turn,
      step: 1,
      message: { role: 'assistant', content },
    },
  }
}

function turnEnd(seq, turn, kind = 'completed', time = 1000) {
  return {
    type: 'turn/end',
    seq,
    time,
    data: { turn, reason: { kind } },
  }
}

function writeEvents(file, events) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`)
}

test('analyzeSessionEvents reports running/idle state, completion, and last response', () => {
  const events = [
    { type: 'session', seq: 0, time: 1000 },
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
    userEvent(2, 'hello'),
    assistantEvent(3, 1, 'first answer'),
    turnEnd(4, 1, 'completed', 1004),
  ]
  const idle = analyzeSessionEvents(events)
  assert.equal(idle.status, 'idle')
  assert.equal(idle.running, false)
  assert.equal(idle.turn, 1)
  assert.equal(idle.response, 'first answer')
  assert.equal(idle.completion.kind, 'completed')
  assert.equal(idle.completion.turn, 1)

  const running = analyzeSessionEvents([
    ...events,
    { type: 'turn/start', seq: 5, time: 1005, data: { turn: 2 } },
  ])
  assert.equal(running.status, 'running')
  assert.equal(running.running, true)
  assert.equal(running.turn, 2)
  assert.equal(running.response, 'first answer')

  const failed = analyzeSessionEvents([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    {
      type: 'turn/end',
      seq: 2,
      time: 1002,
      data: { turn: 1, reason: { kind: 'error', error: { code: 'X', message: 'boom' } } },
    },
  ])
  assert.equal(failed.status, 'idle')
  assert.equal(failed.completion.kind, 'error')
  assert.equal(failed.completion.reason.error.message, 'boom')
})

test('readSessionEvents reads plain and zstd-compressed DSH logs', (t) => {
  const { dshHome } = useInjectFixture(t)
  const sessionId = 'status-session-0001'
  const directory = sessionDir(dshHome, sessionId)
  const events = [
    { type: 'session', seq: 0, time: 1000 },
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
    assistantEvent(2, 1, 'plain answer'),
    turnEnd(3, 1),
  ]
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`)
  assert.deepEqual(readSessionEvents(sessionId), events)

  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    return
  }
  const compressedId = 'status-session-0002'
  const compressedDir = sessionDir(dshHome, compressedId)
  fs.mkdirSync(compressedDir, { recursive: true })
  fs.writeFileSync(
    path.join(compressedDir, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`)),
  )
  assert.deepEqual(readSessionEvents(compressedId), events)
})

test('waitForSessionCompletion waits for the matching turn and returns response/completion', async (t) => {
  const { dshHome } = useInjectFixture(t)
  const sessionId = 'status-session-0003'
  const file = path.join(sessionDir(dshHome, sessionId), 'session.v4.jsonl')
  const before = [
    { type: 'session', seq: 0, time: 1000 },
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
    userEvent(2, 'old prompt'),
    assistantEvent(3, 1, 'old answer'),
    turnEnd(4, 1, 'completed', 1004),
  ]
  writeEvents(file, before)

  const waiting = waitForSessionCompletion({
    sessionId,
    text: 'new prompt',
    baseline: { seq: 4, turn: 1 },
    sentAt: 2000,
    timeoutMs: 2000,
    isLive: () => true,
  })
  setTimeout(() => {
    const after = [
      { type: 'turn/start', seq: 5, time: 2001, data: { turn: 2 } },
      userEvent(6, 'new prompt', 2002),
      assistantEvent(7, 2, 'new answer', 2003),
      turnEnd(8, 2, 'completed', 2004),
    ]
    fs.appendFileSync(file, `${after.map((e) => JSON.stringify(e)).join('\n')}\n`)
  }, 50)
  const result = await waiting
  assert.equal(result.status, 'completed')
  assert.equal(result.completed, true)
  assert.equal(result.timed_out, false)
  assert.equal(result.response, 'new answer')
  assert.equal(result.completion.kind, 'completed')
  assert.equal(result.completion.turn, 2)
})

test('waitForSessionCompletion reports pending on timeout and offline when the session is gone', async (t) => {
  const { dshHome } = useInjectFixture(t)
  const sessionId = 'status-session-0004'
  const file = path.join(sessionDir(dshHome, sessionId), 'session.v4.jsonl')
  writeEvents(file, [{ type: 'session', seq: 0, time: 1000 }])

  const timedOut = await waitForSessionCompletion({
    sessionId,
    text: 'never answered',
    baseline: { seq: 0, turn: 0 },
    sentAt: 2000,
    timeoutMs: 80,
    isLive: () => true,
  })
  assert.equal(timedOut.status, 'pending')
  assert.equal(timedOut.completed, false)
  assert.equal(timedOut.timed_out, true)
  assert.equal(timedOut.response, null)

  const offline = await waitForSessionCompletion({
    sessionId,
    text: 'never logged',
    baseline: { seq: 0, turn: 0 },
    sentAt: 2000,
    timeoutMs: 1000,
    isLive: () => false,
  })
  assert.equal(offline.status, 'offline')
  assert.equal(offline.completed, false)
  assert.equal(offline.timed_out, false)
})
