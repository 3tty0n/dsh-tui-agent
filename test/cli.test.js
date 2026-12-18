import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { registerAgent, replyToMessage, unregisterAgent } from '../src/hub.js'
import { runBin, startMockSession, useInjectFixture, waitFor } from '../support/helpers.js'

function parseJsonLine(result) {
  return JSON.parse(result.stdout.trim())
}

test('list and send work through the CLI', async (t) => {
  const { inject, project } = useInjectFixture(t)
  const mock = await startMockSession(inject, {
    sessionId: 'cli-session-0001',
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const listed = await runBin(['list', '--json'], { env: { AGENT_POSTBOX_INJECT_DIR: inject } })
  assert.equal(listed.code, 0)
  const listResult = parseJsonLine(listed)
  assert.equal(listResult.ok, true)
  assert.equal(listResult.sessions.length, 1)
  assert.equal(listResult.sessions[0].session_id, 'cli-session-0001')

  const textList = await runBin(['list'], { env: { AGENT_POSTBOX_INJECT_DIR: inject } })
  assert.equal(textList.code, 0)
  assert.match(textList.stdout, /cli-session-0001/)

  const sent = await runBin(['send', '--json', 'run', 'the', 'tests'], {
    cwd: project,
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
  })
  assert.equal(sent.code, 0)
  const sentResult = parseJsonLine(sent)
  assert.equal(sentResult.ok, true)
  assert.equal(sentResult.appended, true)
  assert.equal(sentResult.submitted, true)
  assert.equal(sentResult.session.session_id, 'cli-session-0001')
  await waitFor(() => mock.received.length === 2)
  assert.deepEqual(mock.received, [
    { type: 'prompt.append', text: 'run the tests' },
    { type: 'command.execute', command: 'prompt.submit' },
  ])
})

test('send supports prefixes, append-only, submit-only, stdin, and cwd', async (t) => {
  const { inject, project } = useInjectFixture(t)
  const mock = await startMockSession(inject, {
    sessionId: 'cli-session-0002',
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const noSubmit = await runBin(['send', '--json', '--no-submit', '--session', 'cli-', 'draft'], {
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
  })
  assert.equal(noSubmit.code, 0)
  const noSubmitResult = parseJsonLine(noSubmit)
  assert.equal(noSubmitResult.appended, true)
  assert.equal(noSubmitResult.submitted, false)
  await waitFor(() => mock.received.length === 1)
  assert.deepEqual(mock.received, [{ type: 'prompt.append', text: 'draft' }])

  mock.received.length = 0
  const submitOnly = await runBin(['send', '--json', '--submit-only', '--pid', String(process.pid)], {
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
  })
  assert.equal(submitOnly.code, 0)
  assert.equal(parseJsonLine(submitOnly).appended, false)
  await waitFor(() => mock.received.length === 1)
  assert.deepEqual(mock.received, [{ type: 'command.execute', command: 'prompt.submit' }])

  mock.received.length = 0
  const fromStdin = await runBin(['send', '--json', '--cwd', project], {
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
    input: 'from stdin\n',
  })
  assert.equal(fromStdin.code, 0)
  await waitFor(() => mock.received.length === 2)
  assert.deepEqual(mock.received[0], { type: 'prompt.append', text: 'from stdin\n' })

  mock.received.length = 0
  const marker = await runBin(['send', '--json', '--cwd', project, '-'], {
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
    input: 'marker stdin',
  })
  assert.equal(marker.code, 0)
  await waitFor(() => mock.received.length === 2)
  assert.deepEqual(mock.received[0], { type: 'prompt.append', text: 'marker stdin' })
})

test('send surfaces selection errors with exit code 3 and JSON output', async (t) => {
  const { inject, project, root } = useInjectFixture(t)
  const mock = await startMockSession(inject, {
    sessionId: 'cli-session-0003',
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const missing = await runBin(['send', '--json', '--cwd', path.join(root, 'other'), 'x'], {
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
  })
  assert.equal(missing.code, 3)
  const error = parseJsonLine(missing)
  assert.equal(error.ok, false)
  assert.equal(error.error.code, 'SESSION_NOT_FOUND')
  assert.equal(error.error.details.sessions[0].session_id, 'cli-session-0003')

  const human = await runBin(['send', '--cwd', path.join(root, 'other'), 'x'], {
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
  })
  assert.equal(human.code, 3)
  assert.match(human.stderr, /SESSION_NOT_FOUND/)
  assert.match(human.stderr, /cli-session-0003/)
})

test('usage and argument errors use expected exit codes', async () => {
  const help = await runBin(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /^mcp-agent-postbox \d/)

  const version = await runBin(['--version'])
  assert.equal(version.code, 0)
  assert.match(version.stdout, /^mcp-agent-postbox \d/)

  const unknown = await runBin(['bogus'])
  assert.equal(unknown.code, 2)
  assert.match(unknown.stderr, /Unknown command/)

  const badFlag = await runBin(['send', '--bogus', 'hi'])
  assert.equal(badFlag.code, 2)
  assert.match(badFlag.stderr, /Unknown option/)
})

test('CLI agents/send/receive/wait/status work against the agent hub', async (t) => {
  const { project } = useInjectFixture(t)
  registerAgent({ name: 'cli-sender', kind: 'claude-code', cwd: project })
  registerAgent({ name: 'cli-peer', kind: 'codex', cwd: project })
  t.after(() => {
    unregisterAgent({ name: 'cli-sender' })
    unregisterAgent({ name: 'cli-peer' })
  })

  const sent = await runBin(
    [
      'send',
      '--json',
      '--from',
      'cli-sender',
      '--to',
      'cli-peer',
      '--idempotency-key',
      'cli-once',
      'send',
      'via',
      'cli',
    ],
    { cwd: project },
  )
  assert.equal(sent.code, 0, sent.stderr)
  const receipt = parseJsonLine(sent)
  assert.equal(receipt.ok, true)
  assert.equal(receipt.status, 'queued')
  assert.equal(receipt.target_kind, 'agent')
  assert.equal(receipt.from, 'cli-sender')
  assert.equal(receipt.to, 'cli-peer')
  const messageId = receipt.message_id

  const duplicate = await runBin(
    [
      'send',
      '--json',
      '--from',
      'cli-sender',
      '--to',
      'cli-peer',
      '--idempotency-key',
      'cli-once',
      'send',
      'via',
      'cli',
    ],
    { cwd: project },
  )
  assert.equal(duplicate.code, 0, duplicate.stderr)
  const duplicateReceipt = parseJsonLine(duplicate)
  assert.equal(duplicateReceipt.duplicate, true)
  assert.equal(duplicateReceipt.message_id, messageId)

  const agents = await runBin(['agents', '--json'], { cwd: project })
  assert.equal(agents.code, 0, agents.stderr)
  const listedAgents = parseJsonLine(agents).agents
  assert.deepEqual(
    listedAgents.map((agent) => agent.agent_id).sort(),
    ['cli-peer', 'cli-sender'],
  )
  assert.ok(listedAgents.every((agent) => agent.status === 'online'))

  const agentsText = await runBin(['agents'], { cwd: project })
  assert.equal(agentsText.code, 0)
  assert.match(agentsText.stdout, /cli-peer/)

  const received = await runBin(['receive', '--json', '--agent', 'cli-peer'], { cwd: project })
  assert.equal(received.code, 0, received.stderr)
  const inbox = parseJsonLine(received)
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].message_id, messageId)
  assert.equal(inbox.messages[0].message, 'send via cli')

  await replyToMessage({ from: 'cli-peer', messageId, message: 'cli reply' })
  const waited = await runBin(['wait', '--json', '--message', messageId, '--timeout', '1000'], {
    cwd: project,
  })
  assert.equal(waited.code, 0, waited.stderr)
  const waitResult = parseJsonLine(waited)
  assert.equal(waitResult.status, 'completed')
  assert.equal(waitResult.completed, true)
  assert.equal(waitResult.response, 'cli reply')

  const waitedText = await runBin(['wait', '--message', messageId, '--timeout', '0'], {
    cwd: project,
  })
  assert.equal(waitedText.code, 0, waitedText.stderr)
  assert.match(waitedText.stdout, /completed/)
  assert.match(waitedText.stdout, /cli reply/)

  const messageStatus = await runBin(['status', '--json', '--message', messageId], {
    cwd: project,
  })
  assert.equal(messageStatus.code, 0, messageStatus.stderr)
  assert.equal(parseJsonLine(messageStatus).status, 'completed')

  const agentStatus = await runBin(['status', '--json', '--agent', 'cli-peer'], {
    cwd: project,
  })
  assert.equal(agentStatus.code, 0, agentStatus.stderr)
  assert.equal(parseJsonLine(agentStatus).status, 'online')

  const missing = await runBin(['send', '--json', '--to', 'does-not-exist', 'hello'], {
    cwd: project,
  })
  assert.equal(missing.code, 3)
  assert.equal(parseJsonLine(missing).error.code, 'AGENT_NOT_FOUND')
})

test('CLI broadcast, history, and offline queue work', async (t) => {
  const { project } = useInjectFixture(t)
  registerAgent({ name: 'cli-sender', kind: 'claude-code', cwd: project })
  registerAgent({ name: 'peer-bob', kind: 'codex', cwd: project })
  registerAgent({ name: 'peer-carol', kind: 'codex', cwd: project })
  unregisterAgent({ name: 'peer-carol' })
  t.after(() => {
    unregisterAgent({ name: 'cli-sender' })
    unregisterAgent({ name: 'peer-bob' })
    unregisterAgent({ name: 'peer-carol' })
  })

  const broadcast = await runBin(
    [
      'broadcast',
      '--json',
      '--from',
      'cli-sender',
      '--kind',
      'codex',
      '--include-offline',
      'hello',
      'codex',
    ],
    { cwd: project },
  )
  assert.equal(broadcast.code, 0, broadcast.stderr)
  const broadcastResult = parseJsonLine(broadcast)
  assert.equal(broadcastResult.sent_count, 2)
  const offlineTarget = broadcastResult.targets.find((target) => target.agent_id === 'peer-carol')
  assert.equal(offlineTarget.status, 'queued_offline')

  const received = await runBin(['receive', '--json', '--agent', 'peer-carol'], { cwd: project })
  assert.equal(received.code, 0, received.stderr)
  const inbox = parseJsonLine(received)
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].message, 'hello codex')

  const sent = await runBin(
    [
      'send',
      '--json',
      '--from',
      'cli-sender',
      '--to',
      'peer-carol',
      '--idempotency-key',
      'offline-once',
      'offline message',
    ],
    { cwd: project },
  )
  assert.equal(sent.code, 0, sent.stderr)
  assert.equal(parseJsonLine(sent).status, 'queued_offline')

  const agentsAll = await runBin(['agents', '--all', '--json'], { cwd: project })
  assert.equal(agentsAll.code, 0, agentsAll.stderr)
  const carol = parseJsonLine(agentsAll).agents.find((agent) => agent.agent_id === 'peer-carol')
  assert.equal(carol.live, false)
  assert.equal(carol.status, 'offline')

  const history = await runBin(['history', '--json', '--agent', 'peer-carol'], { cwd: project })
  assert.equal(history.code, 0, history.stderr)
  const historyResult = parseJsonLine(history)
  assert.equal(historyResult.messages.length, 2)
  assert.ok(historyResult.messages.some((message) => message.message === 'hello codex'))
  assert.ok(historyResult.messages.some((message) => message.message === 'offline message'))

  const historyText = await runBin(['history', '--agent', 'peer-carol'], { cwd: project })
  assert.equal(historyText.code, 0, historyText.stderr)
  assert.match(historyText.stdout, /hello codex/)
})

test('CLI reports dsh-tui session status and completion from the DSH log', async (t) => {
  const { inject, project, dshHome } = useInjectFixture(t)
  const sessionId = 'cli-track-0001'
  const mock = await startMockSession(inject, {
    sessionId,
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const logFile = path.join(dshHome, 'sessions', '--project--', sessionId, 'session.v4.jsonl')
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  const events = [
    { type: 'session', seq: 0, time: 1000 },
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1002,
      data: {
        content: [{ type: 'text', text: 'status please' }],
        source: { kind: 'user' },
        role: 'user',
        id: 'u1',
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 1003,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'reported' }] } },
    },
    { type: 'turn/end', seq: 4, time: 1004, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  fs.writeFileSync(logFile, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`)

  const status = await runBin(['status', '--json', '--session', sessionId], { cwd: project })
  assert.equal(status.code, 0, status.stderr)
  const payload = parseJsonLine(status)
  assert.equal(payload.status, 'idle')
  assert.equal(payload.response, 'reported')
  assert.equal(payload.completion.kind, 'completed')
  assert.equal(payload.agent.kind, 'dsh-tui')

  const agents = await runBin(['agents', '--json'], { cwd: project })
  assert.equal(agents.code, 0, agents.stderr)
  const sessionAgent = parseJsonLine(agents).agents.find((agent) => agent.agent_id === sessionId)
  assert.equal(sessionAgent.kind, 'dsh-tui')
  assert.equal(sessionAgent.status, 'idle')

  const self = await runBin(['send', '--json', 'self injection'], {
    cwd: project,
    env: { DSH_SESSION_ID: sessionId },
  })
  assert.equal(self.code, 2)
  assert.equal(parseJsonLine(self).error.code, 'INVALID_ARGUMENT')
  assert.equal(mock.received.length, 0)
})

test('CLI claim, task, remind, and prune commands work', async (t) => {
  const { project } = useInjectFixture(t)
  registerAgent({ name: 'alice', kind: 'claude-code', cwd: project })
  registerAgent({ name: 'bob', kind: 'codex', cwd: project })
  t.after(() => {
    unregisterAgent({ name: 'alice' })
    unregisterAgent({ name: 'bob' })
  })

  const claim = await runBin(
    ['claim', '--json', '--from', 'alice', '--note', 'mine', 'src/a.ts'],
    { cwd: project },
  )
  assert.equal(claim.code, 0, claim.stderr)
  const claimResult = parseJsonLine(claim)
  assert.equal(claimResult.agent_id, 'alice')
  assert.match(claimResult.claim_id, /^claim-/)

  const listedClaims = await runBin(['claims', '--json'], { cwd: project })
  assert.equal(listedClaims.code, 0, listedClaims.stderr)
  assert.equal(parseJsonLine(listedClaims).claims.length, 1)

  const released = await runBin(
    ['release', '--json', '--from', 'alice', claimResult.claim_id],
    { cwd: project },
  )
  assert.equal(released.code, 0, released.stderr)
  assert.equal(parseJsonLine(released).count, 1)

  const created = await runBin(
    [
      'task',
      'create',
      '--json',
      '--from',
      'alice',
      '--title',
      'CLI task',
      '--assignee',
      'bob',
      '--tag',
      'cli',
    ],
    { cwd: project },
  )
  assert.equal(created.code, 0, created.stderr)
  const task = parseJsonLine(created)
  assert.equal(task.status, 'open')
  assert.equal(task.assignee, 'bob')

  const listedTasks = await runBin(
    ['task', 'list', '--json', '--assignee', 'bob'],
    { cwd: project },
  )
  assert.equal(listedTasks.code, 0, listedTasks.stderr)
  assert.equal(parseJsonLine(listedTasks).tasks.length, 1)

  const updated = await runBin(
    [
      'task',
      'update',
      '--json',
      '--from',
      'bob',
      task.task_id,
      '--status',
      'done',
      '--result',
      'shipped',
    ],
    { cwd: project },
  )
  assert.equal(updated.code, 0, updated.stderr)
  assert.equal(parseJsonLine(updated).status, 'done')
  assert.equal(parseJsonLine(updated).result, 'shipped')

  const sent = await runBin(
    ['send', '--json', '--from', 'alice', '--to', 'bob', 'hello'],
    { cwd: project },
  )
  assert.equal(sent.code, 0, sent.stderr)
  const reminded = await runBin(['remind', '--json', '--agent', 'bob'], { cwd: project })
  assert.equal(reminded.code, 0, reminded.stderr)
  const reminder = parseJsonLine(reminded)
  assert.equal(reminder.unread_count, 1)
  assert.equal(reminder.messages[0].from, 'alice')

  await new Promise((resolve) => setTimeout(resolve, 5))
  const pruned = await runBin(['prune', '--json', '--older-than-days', '0'], { cwd: project })
  assert.equal(pruned.code, 0, pruned.stderr)
  const pruneResult = parseJsonLine(pruned)
  assert.equal(pruneResult.ok, true)
  assert.ok(pruneResult.messages_removed >= 1)
  assert.ok(pruneResult.requests_removed >= 1)
})
