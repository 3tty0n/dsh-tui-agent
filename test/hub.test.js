import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { AgentError } from '../src/channel.js'
import {
  broadcastMessage,
  detectHarnessIdentity,
  dispatchSend,
  getStatus,
  listAgents,
  listMessages,
  pruneHub,
  receiveMessages,
  registerAgent,
  replyToMessage,
  sendAgentMessage,
  unregisterAgent,
  waitForResponse,
} from '../src/hub.js'
import { startMockSession, useInjectFixture, waitFor } from '../support/helpers.js'

function sessionEvents(events) {
  return `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
}

function writeSessionLog(dshHome, sessionId, events) {
  const file = path.join(dshHome, 'sessions', '--project--', sessionId, 'session.v4.jsonl')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, sessionEvents(events))
  return file
}

test('registerAgent tracks live identities, collisions, and unregister', (t) => {
  const { project } = useInjectFixture(t)
  const claude = registerAgent({ name: 'claude', kind: 'claude-code', cwd: project })
  assert.equal(claude.agent_id, 'claude')
  assert.equal(claude.kind, 'claude-code')
  assert.equal(claude.live, true)
  assert.equal(claude.status, 'online')
  assert.equal(claude.cwd, fs.realpathSync(project))
  assert.equal(listAgents().length, 1)
  assert.equal(listAgents({ kind: 'codex' }).length, 0)
  assert.equal(listAgents({ kind: 'claude-code' }).length, 1)

  registerAgent({ name: 'taken', kind: 'codex', cwd: project, pid: process.ppid })
  assert.throws(
    () => registerAgent({ name: 'taken', kind: 'codex', cwd: project }),
    (error) => error instanceof AgentError && error.code === 'AGENT_NAME_TAKEN',
  )
  unregisterAgent({ name: 'taken', pid: process.ppid })

  assert.throws(
    () => registerAgent({ name: '../escape', kind: 'codex', cwd: project }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  assert.throws(
    () => registerAgent({ name: 'ok', kind: 'bad kind', cwd: project }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )

  unregisterAgent({ name: 'claude' })
  assert.deepEqual(listAgents(), [])
})

test('agents exchange messages, peek/receive, reply, and observe completion', async (t) => {
  const { project } = useInjectFixture(t)
  registerAgent({ name: 'alice', kind: 'claude-code', cwd: project })
  registerAgent({ name: 'bob', kind: 'codex', cwd: project })
  t.after(() => {
    unregisterAgent({ name: 'alice' })
    unregisterAgent({ name: 'bob' })
  })

  const receipt = await dispatchSend({
    from: 'alice',
    to: 'bob',
    text: 'please review the patch',
  })
  assert.equal(receipt.status, 'queued')
  assert.equal(receipt.target_kind, 'agent')
  assert.equal(receipt.from, 'alice')
  assert.equal(receipt.to, 'bob')
  const messageId = receipt.message_id
  assert.match(messageId, /^msg-/)

  const bob = listAgents().find((agent) => agent.agent_id === 'bob')
  assert.equal(bob.unread_count, 1)

  const pending = await waitForResponse({ messageId, timeoutMs: 0 })
  assert.equal(pending.status, 'pending')
  assert.equal(pending.completed, false)
  assert.equal(pending.timed_out, false)

  const peeked = await receiveMessages({ agentId: 'bob', peek: true })
  assert.equal(peeked.messages.length, 1)
  assert.equal(peeked.messages[0].message_id, messageId)
  assert.equal(peeked.messages[0].message, 'please review the patch')
  assert.equal((await receiveMessages({ agentId: 'bob', peek: true })).messages.length, 1)

  const received = await receiveMessages({ agentId: 'bob' })
  assert.equal(received.messages.length, 1)
  assert.equal(received.messages[0].read_at !== null, true)
  assert.equal((await receiveMessages({ agentId: 'bob' })).messages.length, 0)

  const running = await waitForResponse({ messageId, timeoutMs: 0 })
  assert.equal(running.status, 'running')
  assert.equal(running.delivery.state, 'read')

  await assert.rejects(
    () => replyToMessage({ from: 'alice', messageId, message: 'wrong sender' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  const replyReceipt = await replyToMessage({
    from: 'bob',
    messageId,
    message: 'looks good',
  })
  assert.equal(replyReceipt.to, 'alice')
  assert.equal(replyReceipt.reply_to, messageId)
  assert.equal(replyReceipt.conversation_id, receipt.conversation_id)

  const completed = await waitForResponse({ messageId, timeoutMs: 1000 })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.completed, true)
  assert.equal(completed.timed_out, false)
  assert.equal(completed.response, 'looks good')
  assert.equal(completed.reply.from, 'bob')
  assert.equal(completed.reply.reply_to, messageId)
  assert.equal(completed.completion.kind, 'replied')

  const status = await getStatus({ messageId })
  assert.equal(status.status, 'completed')
  assert.equal(status.response, 'looks good')

  const bobStatus = await getStatus({ agentId: 'bob' })
  assert.equal(bobStatus.status, 'online')
  assert.equal(bobStatus.live, true)
  assert.equal(bobStatus.unread_count, 0)

  await assert.rejects(
    () => dispatchSend({ from: 'alice', to: 'alice', text: 'loop' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  await assert.rejects(
    () => dispatchSend({ from: 'alice', to: 'nobody', text: 'hello' }),
    (error) => error.code === 'AGENT_NOT_FOUND',
  )
})

test('dispatchSend targets dsh-tui sessions and waitForResponse returns response/status', async (t) => {
  const { inject, project, dshHome } = useInjectFixture(t)
  const sessionId = 'hub-session-0001'
  const mock = await startMockSession(inject, {
    sessionId,
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const logFile = writeSessionLog(dshHome, sessionId, [
    { type: 'session', seq: 0, time: 1000 },
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1002,
      data: {
        content: [{ type: 'text', text: 'old prompt' }],
        source: { kind: 'user' },
        role: 'user',
        id: 'old-user',
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 1003,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] },
      },
    },
    { type: 'turn/end', seq: 4, time: 1004, data: { turn: 1, reason: { kind: 'completed' } } },
  ])

  const receipt = await dispatchSend({
    from: 'alice',
    to: sessionId,
    text: 'do the work',
  })
  assert.equal(receipt.status, 'injected')
  assert.equal(receipt.target_kind, 'dsh-tui')
  assert.equal(receipt.session.session_id, sessionId)
  await waitFor(() => mock.received.length === 2)
  assert.deepEqual(mock.received, [
    { type: 'prompt.append', text: 'do the work' },
    { type: 'command.execute', command: 'prompt.submit' },
  ])

  const pending = await waitForResponse({ messageId: receipt.message_id, timeoutMs: 0 })
  assert.equal(pending.status, 'pending')
  assert.equal(pending.completed, false)
  assert.equal(pending.target.kind, 'dsh-tui')
  assert.equal(pending.target.status, 'idle')
  assert.equal(pending.target.completion.kind, 'completed')

  fs.appendFileSync(
    logFile,
    sessionEvents([
      { type: 'turn/start', seq: 5, time: 2001, data: { turn: 2 } },
      {
        type: 'user/message',
        seq: 6,
        time: 2002,
        data: {
          content: [{ type: 'text', text: 'do the work' }],
          source: { kind: 'user' },
          role: 'user',
          id: 'new-user',
        },
      },
      { type: 'assistant/message', seq: 7, time: 2003, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'work done' }] } } },
      { type: 'turn/end', seq: 8, time: 2004, data: { turn: 2, reason: { kind: 'completed' } } },
    ]),
  )

  const completed = await waitForResponse({ messageId: receipt.message_id, timeoutMs: 1000 })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.completed, true)
  assert.equal(completed.response, 'work done')
  assert.equal(completed.completion.kind, 'completed')
  assert.equal(completed.completion.turn, 2)

  const sessionStatus = await getStatus({ sessionId })
  assert.equal(sessionStatus.status, 'idle')
  assert.equal(sessionStatus.response, 'work done')
  assert.equal(sessionStatus.completion.kind, 'completed')
  assert.equal(sessionStatus.agent.kind, 'dsh-tui')

  const agents = listAgents()
  const sessionAgent = agents.find((agent) => agent.agent_id === sessionId)
  assert.equal(sessionAgent.kind, 'dsh-tui')
  assert.equal(sessionAgent.status, 'idle')

  const byDefaultCwd = await dispatchSend({ from: 'cli', text: 'by cwd', cwd: project })
  assert.equal(byDefaultCwd.to, sessionId)
  await waitFor(() => mock.received.length === 4)
})

test('known offline agents receive durable queued messages and metadata is exposed', async (t) => {
  const { project } = useInjectFixture(t)
  const bob = registerAgent({
    name: 'bob',
    kind: 'codex',
    cwd: project,
    role: 'reviewer',
    capabilities: ['review', 'tool:websearch'],
    state: 'idle',
  })
  assert.equal(bob.role, 'reviewer')
  assert.deepEqual(bob.capabilities, ['review', 'tool:websearch'])
  assert.equal(bob.agent_state, 'idle')
  registerAgent({ name: 'alice', kind: 'claude-code', cwd: project })
  t.after(() => {
    unregisterAgent({ name: 'alice' })
    unregisterAgent({ name: 'bob' })
  })

  unregisterAgent({ name: 'bob' })
  assert.deepEqual(listAgents().map((agent) => agent.agent_id), ['alice'])
  const offline = listAgents({ includeStale: true }).find((agent) => agent.agent_id === 'bob')
  assert.equal(offline.live, false)
  assert.equal(offline.status, 'offline')
  assert.equal(offline.role, 'reviewer')
  assert.deepEqual(offline.capabilities, ['review', 'tool:websearch'])

  const receipt = await dispatchSend({
    from: 'alice',
    to: 'bob',
    text: 'queued while offline',
    idempotencyKey: 'once-1',
  })
  assert.equal(receipt.status, 'queued_offline')
  assert.equal(receipt.target_live, false)
  const duplicate = await dispatchSend({
    from: 'alice',
    to: 'bob',
    text: 'queued while offline',
    idempotencyKey: 'once-1',
  })
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.message_id, receipt.message_id)
  await assert.rejects(
    () =>
      dispatchSend({
        from: 'alice',
        to: 'bob',
        text: 'different content',
        idempotencyKey: 'once-1',
      }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )

  const pending = await waitForResponse({ messageId: receipt.message_id, timeoutMs: 0 })
  assert.equal(pending.status, 'offline')
  assert.equal(pending.completed, false)
  assert.equal(pending.delivery.state, 'queued')

  registerAgent({ name: 'bob', kind: 'codex', cwd: project })
  const reRegistered = listAgents().find((agent) => agent.agent_id === 'bob')
  assert.equal(reRegistered.status, 'online')
  assert.equal(reRegistered.agent_state, 'idle')
  const inbox = await receiveMessages({ agentId: 'bob' })
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].message, 'queued while offline')
  assert.equal(inbox.messages[0].message_id, receipt.message_id)

  const reply = await replyToMessage({
    from: 'bob',
    messageId: receipt.message_id,
    message: 'done later',
  })
  assert.equal(reply.to, 'alice')
  const completed = await waitForResponse({ messageId: receipt.message_id, timeoutMs: 1000 })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.response, 'done later')

  const history = listMessages({ agentId: 'alice', withAgent: 'bob' })
  assert.equal(history.length, 2)
  const replyItem = history.find((message) => message.reply_to === receipt.message_id)
  assert.equal(replyItem.message, 'done later')
  const original = history.find((message) => message.message_id === receipt.message_id)
  assert.equal(original.message, 'queued while offline')
  assert.equal(original.read_at !== null, true)
  const thread = listMessages({ conversationId: receipt.conversation_id })
  assert.equal(thread.length, 2)
})

test('broadcastMessage filters targets and can queue for offline agents', async (t) => {
  const { project } = useInjectFixture(t)
  registerAgent({ name: 'alice', kind: 'claude-code', cwd: project })
  registerAgent({ name: 'bob', kind: 'codex', cwd: project })
  registerAgent({ name: 'carol', kind: 'codex', cwd: project })
  registerAgent({ name: 'dave', kind: 'claude-code', cwd: project })
  unregisterAgent({ name: 'carol' })
  t.after(() => {
    unregisterAgent({ name: 'alice' })
    unregisterAgent({ name: 'bob' })
    unregisterAgent({ name: 'carol' })
    unregisterAgent({ name: 'dave' })
  })

  const allLive = await broadcastMessage({ from: 'alice', text: 'hello team' })
  assert.equal(allLive.sent_count, 2)
  assert.deepEqual(
    allLive.targets.map((target) => target.agent_id).sort(),
    ['bob', 'dave'],
  )
  assert.ok(allLive.targets.every((target) => target.status === 'queued'))

  const codexOnly = await broadcastMessage({ from: 'alice', text: 'hello codex', kind: 'codex' })
  assert.equal(codexOnly.sent_count, 1)
  assert.equal(codexOnly.targets[0].agent_id, 'bob')

  const withOffline = await broadcastMessage({
    from: 'alice',
    text: 'hello offline codex',
    kind: 'codex',
    includeOffline: true,
  })
  assert.equal(withOffline.sent_count, 2)
  const carolTarget = withOffline.targets.find((target) => target.agent_id === 'carol')
  assert.equal(carolTarget.status, 'queued_offline')
  assert.equal(carolTarget.live, false)
  const carolInbox = await receiveMessages({ agentId: 'carol' })
  assert.equal(carolInbox.messages.length, 1)
  assert.equal(carolInbox.messages[0].message, 'hello offline codex')
})

test('wake injects a notification into a target agent dsh-tui session', async (t) => {
  const { inject, project } = useInjectFixture(t)
  const sessionId = 'wake-session-0001'
  const mock = await startMockSession(inject, {
    sessionId,
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())
  registerAgent({ name: 'alice', kind: 'claude-code', cwd: project })
  registerAgent({ name: 'bob', kind: 'dsh-tui', cwd: project, sessionId })
  registerAgent({ name: 'carol', kind: 'codex', cwd: project })
  t.after(() => {
    unregisterAgent({ name: 'alice' })
    unregisterAgent({ name: 'bob' })
    unregisterAgent({ name: 'carol' })
  })

  const receipt = await dispatchSend({
    from: 'alice',
    to: 'bob',
    text: 'please wake up',
    wake: true,
  })
  assert.equal(receipt.status, 'queued')
  assert.equal(receipt.wake.delivered, true)
  assert.equal(receipt.wake.session_id, sessionId)
  await waitFor(() => mock.received.length === 2)
  assert.equal(mock.received[0].type, 'prompt.append')
  assert.match(mock.received[0].text, /New message from alice/)
  assert.match(mock.received[0].text, new RegExp(receipt.message_id))
  assert.deepEqual(mock.received[1], { type: 'command.execute', command: 'prompt.submit' })

  const inbox = await receiveMessages({ agentId: 'bob' })
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].message, 'please wake up')

  const noSession = await dispatchSend({
    from: 'alice',
    to: 'carol',
    text: 'no wake target',
    wake: true,
  })
  assert.equal(noSession.wake.attempted, true)
  assert.equal(noSession.wake.delivered, false)
  assert.equal(noSession.wake.reason, 'no_session_id')
})

test('detectHarnessIdentity recognizes harness session environment variables', () => {
  const dsh = detectHarnessIdentity({ DSH_SESSION_ID: '1c64c7de-3e1a-4d35-9652-2df2b2e74b58' })
  assert.equal(dsh.kind, 'dsh-tui')
  assert.equal(dsh.sessionId, '1c64c7de-3e1a-4d35-9652-2df2b2e74b58')
  assert.match(dsh.name, /^dsh-tui-1c64c7de$/)

  const claude = detectHarnessIdentity({
    CLAUDE_CODE_SESSION_ID: 'abc-def-12345678',
    DSH_SESSION_ID: 'ignored',
  })
  assert.equal(claude.kind, 'claude-code')
  assert.match(claude.name, /^claude-abcdef12$/)
  assert.equal(detectHarnessIdentity({}), null)
})

test('message TTL expires queued deliveries and pruneHub removes old data', async (t) => {
  const { project } = useInjectFixture(t)
  registerAgent({ name: 'alice', kind: 'claude-code', cwd: project })
  registerAgent({ name: 'bob', kind: 'codex', cwd: project })
  t.after(() => {
    unregisterAgent({ name: 'alice' })
    unregisterAgent({ name: 'bob' })
  })

  const temporary = await dispatchSend({
    from: 'alice',
    to: 'bob',
    text: 'temporary',
    ttlMs: 20,
  })
  assert.equal(temporary.expires_at !== null, true)
  await new Promise((resolve) => setTimeout(resolve, 40))
  const inbox = await receiveMessages({ agentId: 'bob' })
  assert.equal(inbox.messages.length, 0)
  const expired = await waitForResponse({ messageId: temporary.message_id, timeoutMs: 0 })
  assert.equal(expired.status, 'expired')
  assert.equal(expired.completed, false)
  assert.equal(expired.delivery.state, 'expired')
  const history = listMessages({ agentId: 'alice', withAgent: 'bob' })
  assert.equal(history[0].expired, true)
  assert.equal(history[0].expires_at !== null, true)

  await dispatchSend({ from: 'alice', to: 'bob', text: 'old message' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const summary = pruneHub({ olderThanMs: 1 })
  assert.equal(summary.expired_messages, 1)
  assert.ok(summary.messages_removed >= 1)
  assert.ok(summary.requests_removed >= 2)
  assert.equal(listMessages({ agentId: 'alice' }).length, 0)
  assert.equal((await receiveMessages({ agentId: 'bob' })).messages.length, 0)
})
