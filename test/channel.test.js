import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  AgentError,
  MAX_TEXT_BYTES,
  buildPayload,
  listSessions,
  publicSession,
  resolveTarget,
  sendToTarget,
  writePayload,
} from '../src/channel.js'
import { startMockSession, useInjectFixture, waitFor, writeServersFile } from '../support/helpers.js'

test('listSessions hides stale records and sorts live sessions newest first', async (t) => {
  const { inject, root } = useInjectFixture(t)
  const projectA = root
  const projectB = root + '-b'
  const first = await startMockSession(inject, {
    sessionId: 'session-first-0001',
    cwd: projectA,
    startedAt: 1000,
  })
  const second = await startMockSession(inject, {
    sessionId: 'session-second-0002',
    cwd: projectB,
    startedAt: 2000,
  })
  t.after(async () => {
    await first.close()
    await second.close()
  })
  const records = JSON.parse(fs.readFileSync(`${inject}/servers.json`, 'utf8'))
  records.push(
    { pid: 999999999, sessionId: 'session-dead-0003', cwd: projectA, socketPath: first.socketPath + '.dead', startedAt: 3000 },
    { pid: process.pid, sessionId: 'session-nosock-0004', cwd: projectA, socketPath: first.socketPath + '.missing', startedAt: 4000 },
  )
  writeServersFile(inject, records)

  const live = listSessions()
  assert.deepEqual(live.map((s) => s.sessionId), ['session-second-0002', 'session-first-0001'])
  assert.ok(live.every((s) => s.live === true))

  const all = listSessions({ includeStale: true })
  assert.equal(all.length, 4)
  assert.deepEqual(
    all.filter((s) => !s.live).map((s) => s.sessionId).sort(),
    ['session-dead-0003', 'session-nosock-0004'],
  )

  const filtered = listSessions({ cwd: projectA })
  assert.deepEqual(filtered.map((s) => s.sessionId), ['session-first-0001'])
  assert.equal(publicSession(filtered[0]).session_id, 'session-first-0001')
})

test('resolveTarget handles id, prefix, pid, cwd, and ambiguity', async (t) => {
  const { inject, root } = useInjectFixture(t)
  const projectA = root
  const projectB = root + '-b'
  const one = await startMockSession(inject, {
    sessionId: 'alpha-1111',
    cwd: projectA,
  })
  const two = await startMockSession(inject, {
    sessionId: 'alpha-2222',
    cwd: projectB,
  })
  const three = await startMockSession(inject, {
    sessionId: 'beta-3333',
    cwd: projectA,
  })
  t.after(async () => {
    await one.close()
    await two.close()
    await three.close()
  })

  assert.equal(resolveTarget({ sessionId: 'alpha-1111' }).sessionId, 'alpha-1111')
  assert.equal(resolveTarget({ sessionId: 'beta' }).sessionId, 'beta-3333')
  assert.throws(
    () => resolveTarget({ pid: process.pid }),
    (error) => error.code === 'AMBIGUOUS_SESSION' && error.details.sessions.length === 3,
  )
  assert.throws(
    () => resolveTarget({ cwd: projectA }),
    (error) => error.code === 'AMBIGUOUS_SESSION' && error.details.sessions.length === 2,
  )
  assert.equal(resolveTarget({ cwd: projectB }).sessionId, 'alpha-2222')
  assert.throws(
    () => resolveTarget({ sessionId: 'alph' }),
    (error) => error.code === 'AMBIGUOUS_SESSION' && error.details.sessions.length === 2,
  )
  assert.throws(
    () => resolveTarget({ sessionId: 'al' }),
    (error) => error.code === 'SESSION_NOT_FOUND',
  )
  assert.throws(
    () => resolveTarget({ sessionId: 'alpha-1111', pid: process.pid }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  assert.throws(
    () => resolveTarget({ sessionId: '../etc/passwd' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  assert.throws(
    () => resolveTarget({ cwd: '/nonexistent-mcp-agent-postbox-path' }),
    (error) => error.code === 'SESSION_NOT_FOUND' && error.details.sessions.length === 3,
  )
})

test('resolveTarget selects by pid when one session has it', async (t) => {
  const { inject, root } = useInjectFixture(t)
  const mock = await startMockSession(inject, { sessionId: 'pid-session-0001', cwd: root })
  t.after(() => mock.close())
  assert.equal(resolveTarget({ pid: process.pid }).sessionId, 'pid-session-0001')
})

test('resolveTarget reports no sessions when discovery is empty', (t) => {
  useInjectFixture(t)
  assert.throws(
    () => resolveTarget({}),
    (error) => error.code === 'SESSION_NOT_FOUND' && error.details.sessions.length === 0,
  )
})

test('buildPayload validates text and orders append before submit', () => {
  assert.equal(
    buildPayload('hi'),
    '{"type":"prompt.append","text":"hi"}\n{"type":"command.execute","command":"prompt.submit"}\n',
  )
  assert.equal(buildPayload('hi', false), '{"type":"prompt.append","text":"hi"}\n')
  assert.equal(
    buildPayload(undefined, true),
    '{"type":"command.execute","command":"prompt.submit"}\n',
  )
  assert.throws(
    () => buildPayload('   '),
    (error) => error instanceof AgentError && error.code === 'INVALID_ARGUMENT',
  )
  assert.throws(
    () => buildPayload('x'.repeat(MAX_TEXT_BYTES + 1)),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  assert.throws(() => buildPayload(undefined, false), (error) => error.code === 'INVALID_ARGUMENT')
})

test('sendToTarget writes newline-delimited JSON to the session socket', async (t) => {
  const { inject, root } = useInjectFixture(t)
  const mock = await startMockSession(inject, { sessionId: 'socket-test-0001', cwd: root })
  t.after(() => mock.close())

  await sendToTarget(mock.record, { text: 'hello\nworld', submit: true })
  await waitFor(() => mock.received.length === 2)
  assert.deepEqual(mock.received, [
    { type: 'prompt.append', text: 'hello\nworld' },
    { type: 'command.execute', command: 'prompt.submit' },
  ])

  mock.received.length = 0
  await sendToTarget(mock.record, { text: 'draft', submit: false })
  await waitFor(() => mock.received.length === 1)
  assert.deepEqual(mock.received, [{ type: 'prompt.append', text: 'draft' }])

  mock.received.length = 0
  await sendToTarget(mock.record, { text: undefined, submit: true })
  await waitFor(() => mock.received.length === 1)
  assert.deepEqual(mock.received, [{ type: 'command.execute', command: 'prompt.submit' }])
})

test('writePayload reports unreachable sockets as SESSION_UNREACHABLE', async (t) => {
  const { inject, root } = useInjectFixture(t)
  await assert.rejects(
    () => writePayload(`${inject}/missing.sock`, '{"type":"prompt.append","text":"x"}\n', 500),
    (error) => error.code === 'SESSION_UNREACHABLE',
  )
  void root
})
