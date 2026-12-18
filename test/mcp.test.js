import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  runBin,
  startMcpProcess,
  startMockSession,
  useInjectFixture,
  waitFor,
} from '../support/helpers.js'

const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))

function requestLines() {
  return [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'send_message', arguments: { message: 'via mcp', session_id: 'mcp-session-0001' } },
    },
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'send_message', arguments: { message: 'by cwd' } },
    },
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'send_message', arguments: { message: 'missing', session_id: 'does-not-exist' } },
    },
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'send_message', arguments: { message: 'draft', session_id: 'mcp-session-0001', submit: false } },
    },
    { jsonrpc: '2.0', id: 8, method: 'bogus/method' },
  ]
}

test('MCP server exposes tools and forwards prompts', async (t) => {
  const { inject, project } = useInjectFixture(t)
  const mock = await startMockSession(inject, {
    sessionId: 'mcp-session-0001',
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const input = requestLines().map((line) => JSON.stringify(line)).join('\n') + '\n'
  const result = await runBin(['mcp'], {
    cwd: project,
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
    input,
  })
  assert.equal(result.code, 0, result.stderr)
  const responses = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(responses.length, 8)
  const byId = new Map(responses.map((response) => [response.id, response]))

  const init = byId.get(1).result
  assert.equal(init.protocolVersion, '2025-06-18')
  assert.equal(init.serverInfo.name, 'mcp-agent-postbox')
  assert.equal(init.serverInfo.version, pkg.version)
  assert.deepEqual(init.capabilities.tools, { listChanged: false })
  assert.match(init.instructions, /list_sessions/)

  const tools = byId.get(2).result.tools
  assert.deepEqual(tools.map((tool) => tool.name), [
    'list_sessions',
    'send_message',
    'register_agent',
    'list_agents',
    'broadcast_message',
    'list_messages',
    'receive_messages',
    'reply',
    'wait_for_response',
    'get_status',
    'claim_paths',
    'list_claims',
    'release_claims',
    'create_task',
    'update_task',
    'list_tasks',
  ])
  assert.deepEqual(tools[1].inputSchema.required, ['message'])

  const sessions = JSON.parse(byId.get(3).result.content[0].text).sessions
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].session_id, 'mcp-session-0001')

  const sent = JSON.parse(byId.get(4).result.content[0].text)
  assert.equal(sent.ok, true)
  assert.equal(sent.appended, true)
  assert.equal(sent.submitted, true)

  const byCwd = JSON.parse(byId.get(5).result.content[0].text)
  assert.equal(byCwd.ok, true)
  assert.equal(byCwd.session.session_id, 'mcp-session-0001')

  assert.equal(byId.get(6).result.isError, true)
  const missing = JSON.parse(byId.get(6).result.content[0].text)
  assert.equal(missing.code, 'SESSION_NOT_FOUND')

  const draft = JSON.parse(byId.get(7).result.content[0].text)
  assert.equal(draft.ok, true)
  assert.equal(draft.submitted, false)

  assert.equal(byId.get(8).error.code, -32601)

  await waitFor(() => mock.received.length === 5)
  assert.deepEqual(mock.received, [
    { type: 'prompt.append', text: 'via mcp' },
    { type: 'command.execute', command: 'prompt.submit' },
    { type: 'prompt.append', text: 'by cwd' },
    { type: 'command.execute', command: 'prompt.submit' },
    { type: 'prompt.append', text: 'draft' },
  ])
})

test('MCP server rejects malformed input and unknown tools', async (t) => {
  const { inject, project } = useInjectFixture(t)
  const mock = await startMockSession(inject, {
    sessionId: 'mcp-session-0002',
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const lines = [
    '{not json',
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send_message', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
  ]
  const result = await runBin(['mcp'], {
    cwd: project,
    env: { AGENT_POSTBOX_INJECT_DIR: inject },
    input: lines.join('\n') + '\n',
  })
  assert.equal(result.code, 0, result.stderr)
  const responses = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(responses.length, 4)
  assert.equal(responses[0].error.code, -32700)
  assert.equal(responses[1].error.code, -32602)
  assert.equal(responses[2].result.isError, true)
  assert.equal(responses[3].result.protocolVersion, '2024-11-05')
})

test('MCP agents communicate, reply, wait for responses, and report status', async (t) => {
  const { project } = useInjectFixture(t)
  const claude = await startMcpProcess(['--name', 'claude', '--kind', 'claude-code'], {
    cwd: project,
  })
  const codex = await startMcpProcess(['--name', 'codex', '--kind', 'codex'], {
    cwd: project,
  })
  t.after(async () => {
    await claude.close()
    await codex.close()
  })

  const listed = await claude.callToolJson('list_agents', {})
  const ids = listed.payload.agents.map((agent) => agent.agent_id).sort()
  assert.deepEqual(ids, ['claude', 'codex'])
  assert.ok(listed.payload.agents.every((agent) => agent.status === 'online'))

  const sent = await claude.callToolJson('send_message', {
    to: 'codex',
    message: 'ping from claude',
    idempotency_key: 'ping-1',
  })
  assert.equal(sent.payload.status, 'queued')
  assert.equal(sent.payload.from, 'claude')
  assert.equal(sent.payload.to, 'codex')
  const messageId = sent.payload.message_id

  const duplicate = await claude.callToolJson('send_message', {
    to: 'codex',
    message: 'ping from claude',
    idempotency_key: 'ping-1',
  })
  assert.equal(duplicate.payload.duplicate, true)
  assert.equal(duplicate.payload.message_id, messageId)

  const inbox = await codex.callToolJson('receive_messages', { wait_ms: 1000 })
  assert.equal(inbox.payload.messages.length, 1)
  assert.equal(inbox.payload.messages[0].message_id, messageId)
  assert.equal(inbox.payload.messages[0].from, 'claude')
  assert.equal(inbox.payload.messages[0].message, 'ping from claude')

  const replied = await codex.callToolJson('reply', {
    message_id: messageId,
    message: 'pong from codex',
  })
  assert.equal(replied.payload.to, 'claude')
  assert.equal(replied.payload.reply_to, messageId)

  const waited = await claude.callToolJson('wait_for_response', {
    message_id: messageId,
    timeout_ms: 1000,
  })
  assert.equal(waited.payload.status, 'completed')
  assert.equal(waited.payload.completed, true)
  assert.equal(waited.payload.timed_out, false)
  assert.equal(waited.payload.response, 'pong from codex')
  assert.equal(waited.payload.reply.from, 'codex')
  assert.equal(waited.payload.completion.kind, 'replied')

  const messageStatus = await claude.callToolJson('get_status', { message_id: messageId })
  assert.equal(messageStatus.payload.status, 'completed')
  assert.equal(messageStatus.payload.response, 'pong from codex')

  const history = await claude.callToolJson('list_messages', { with_agent: 'codex' })
  assert.equal(history.payload.messages.length, 2)
  assert.ok(history.payload.messages.some((message) => message.message === 'ping from claude'))
  assert.ok(history.payload.messages.some((message) => message.message === 'pong from codex'))

  const codexStatus = await claude.callToolJson('get_status', { agent_id: 'codex' })
  assert.equal(codexStatus.payload.status, 'online')
  assert.equal(codexStatus.payload.live, true)

  const renamed = await claude.callToolJson('register_agent', {
    name: 'claude-code',
    role: 'reviewer',
    capabilities: ['review', 'tool:websearch'],
    state: 'working',
  })
  assert.equal(renamed.payload.agent_id, 'claude-code')
  assert.equal(renamed.payload.role, 'reviewer')
  assert.deepEqual(renamed.payload.capabilities, ['review', 'tool:websearch'])
  assert.equal(renamed.payload.agent_state, 'working')
  const afterRename = await claude.callToolJson('list_agents', {})
  const renamedIds = afterRename.payload.agents.map((agent) => agent.agent_id).sort()
  assert.deepEqual(renamedIds, ['claude-code', 'codex'])

  const followUp = await codex.callToolJson('send_message', {
    to: 'claude-code',
    message: 'after rename',
  })
  const claudeInbox = await claude.callToolJson('receive_messages', { wait_ms: 1000 })
  assert.equal(claudeInbox.payload.messages.length, 1)
  assert.equal(claudeInbox.payload.messages[0].message_id, followUp.payload.message_id)

  const broadcast = await codex.callToolJson('broadcast_message', {
    message: 'broadcast from codex',
    kind: 'claude-code',
  })
  assert.equal(broadcast.payload.sent_count, 1)
  assert.equal(broadcast.payload.targets[0].agent_id, 'claude-code')
  const broadcastInbox = await claude.callToolJson('receive_messages', { wait_ms: 1000 })
  assert.equal(broadcastInbox.payload.messages.length, 1)
  assert.equal(broadcastInbox.payload.messages[0].message, 'broadcast from codex')
})

test('MCP send_message to a dsh-tui session returns response, completion, and status', async (t) => {
  const { inject, project, dshHome } = useInjectFixture(t)
  const sessionId = 'mcp-track-0001'
  const mock = await startMockSession(inject, {
    sessionId,
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const logFile = path.join(dshHome, 'sessions', '--project--', sessionId, 'session.v4.jsonl')
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  const baseline = [
    { type: 'session', seq: 0, time: 1000 },
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1002,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } },
    },
    { type: 'turn/end', seq: 3, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  fs.writeFileSync(logFile, `${baseline.map((event) => JSON.stringify(event)).join('\n')}\n`)

  const caller = await startMcpProcess(['--name', 'caller', '--kind', 'claude-code'], {
    cwd: project,
  })
  t.after(async () => {
    await caller.close()
  })

  const before = await caller.callToolJson('get_status', { session_id: sessionId })
  assert.equal(before.payload.status, 'idle')
  assert.equal(before.payload.response, 'old answer')
  assert.equal(before.payload.completion.kind, 'completed')

  const sent = await caller.callToolJson('send_message', {
    to: sessionId,
    message: 'run the checks',
  })
  assert.equal(sent.payload.status, 'injected')
  assert.equal(sent.payload.target_kind, 'dsh-tui')
  assert.equal(sent.payload.to, sessionId)
  await waitFor(() => mock.received.length === 2)
  assert.deepEqual(mock.received, [
    { type: 'prompt.append', text: 'run the checks' },
    { type: 'command.execute', command: 'prompt.submit' },
  ])

  const waiting = caller.callToolJson('wait_for_response', {
    message_id: sent.payload.message_id,
    timeout_ms: 2000,
  })
  await new Promise((resolve) => setTimeout(resolve, 80))
  const added = [
    { type: 'turn/start', seq: 4, time: 2001, data: { turn: 2 } },
    {
      type: 'user/message',
      seq: 5,
      time: 2002,
      data: {
        content: [{ type: 'text', text: 'run the checks' }],
        source: { kind: 'user' },
        role: 'user',
        id: 'new-user',
      },
    },
    {
      type: 'assistant/message',
      seq: 6,
      time: 2003,
      data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'all green' }] } },
    },
    { type: 'turn/end', seq: 7, time: 2004, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  fs.appendFileSync(logFile, `${added.map((event) => JSON.stringify(event)).join('\n')}\n`)

  const waited = await waiting
  assert.equal(waited.payload.status, 'completed')
  assert.equal(waited.payload.completed, true)
  assert.equal(waited.payload.timed_out, false)
  assert.equal(waited.payload.response, 'all green')
  assert.equal(waited.payload.completion.kind, 'completed')
  assert.equal(waited.payload.completion.turn, 2)

  const messageStatus = await caller.callToolJson('get_status', {
    message_id: sent.payload.message_id,
  })
  assert.equal(messageStatus.payload.status, 'completed')
  assert.equal(messageStatus.payload.response, 'all green')

  const after = await caller.callToolJson('get_status', { session_id: sessionId })
  assert.equal(after.payload.status, 'idle')
  assert.equal(after.payload.response, 'all green')
  assert.equal(after.payload.turn, 2)

  const slow = await caller.callToolJson('send_message', {
    to: sessionId,
    message: 'slow task',
  })
  await waitFor(() => mock.received.length === 4)
  const timedOut = await caller.callToolJson('wait_for_response', {
    message_id: slow.payload.message_id,
    timeout_ms: 60,
  })
  assert.equal(timedOut.payload.status, 'pending')
  assert.equal(timedOut.payload.completed, false)
  assert.equal(timedOut.payload.timed_out, true)
  assert.equal(timedOut.payload.response, null)
})

test('MCP server falls back to a unique agent name when the requested name is taken', async (t) => {
  const { project } = useInjectFixture(t)
  const first = await startMcpProcess(['--name', 'shared', '--kind', 'codex'], { cwd: project })
  const second = await startMcpProcess(['--name', 'shared', '--kind', 'codex'], { cwd: project })
  t.after(async () => {
    await first.close()
    await second.close()
  })
  const listed = await first.callToolJson('list_agents', {})
  const ids = listed.payload.agents.map((agent) => agent.agent_id).sort()
  assert.equal(ids.length, 2)
  assert.ok(ids.includes('shared'))
  const other = ids.find((id) => id !== 'shared')
  assert.match(other, /^shared-\d+$/)
  assert.equal(other, `shared-${second.child.pid}`)
})

test('MCP server auto-detects a dsh-tui session identity and supports wake', async (t) => {
  const { inject, project } = useInjectFixture(t)
  const sessionId = 'auto-session-0001'
  const mock = await startMockSession(inject, {
    sessionId,
    cwd: project,
    pid: process.pid,
  })
  t.after(() => mock.close())

  const bot = await startMcpProcess([], {
    cwd: project,
    env: { DSH_SESSION_ID: sessionId },
  })
  const sender = await startMcpProcess(['--name', 'sender', '--kind', 'claude-code'], {
    cwd: project,
    env: { DSH_SESSION_ID: '' },
  })
  t.after(async () => {
    await bot.close()
    await sender.close()
  })

  const listed = await sender.callToolJson('list_agents', {})
  const auto = listed.payload.agents.find((agent) => agent.kind === 'dsh-tui' && agent.transport === 'mailbox')
  assert.ok(auto, JSON.stringify(listed.payload.agents))
  assert.match(auto.agent_id, /^dsh-tui-/)
  assert.equal(auto.session_id, sessionId)

  const sent = await sender.callToolJson('send_message', {
    to: auto.agent_id,
    message: 'hello tui agent',
    wake: true,
  })
  assert.equal(sent.payload.status, 'queued')
  assert.equal(sent.payload.wake.delivered, true)
  await waitFor(() => mock.received.length === 2)
  assert.match(mock.received[0].text, /New message from sender/)

  const inbox = await bot.callToolJson('receive_messages', { wait_ms: 1000 })
  assert.equal(inbox.payload.messages.length, 1)
  assert.equal(inbox.payload.messages[0].message, 'hello tui agent')
  const replied = await bot.callToolJson('reply', {
    message_id: inbox.payload.messages[0].message_id,
    message: 'tui agent here',
  })
  assert.equal(replied.payload.to, 'sender')
  const waited = await sender.callToolJson('wait_for_response', {
    message_id: sent.payload.message_id,
    timeout_ms: 1000,
  })
  assert.equal(waited.payload.status, 'completed')
  assert.equal(waited.payload.response, 'tui agent here')
})

test('MCP server exposes advisory path claims and the task board', async (t) => {
  const { project } = useInjectFixture(t)
  const alice = await startMcpProcess(['--name', 'alice', '--kind', 'claude-code'], { cwd: project })
  const bob = await startMcpProcess(['--name', 'bob', '--kind', 'codex'], { cwd: project })
  t.after(async () => {
    await alice.close()
    await bob.close()
  })

  const claim = await alice.callToolJson('claim_paths', {
    paths: ['src/a.ts'],
    note: 'editing a',
  })
  assert.equal(claim.payload.agent_id, 'alice')
  assert.equal(claim.payload.note, 'editing a')
  const conflict = await bob.callToolJson('claim_paths', { paths: ['src/a.ts'] })
  assert.equal(conflict.result.isError, true)
  assert.equal(conflict.payload.code, 'CLAIM_CONFLICT')
  const listedClaims = await bob.callToolJson('list_claims', {})
  assert.equal(listedClaims.payload.claims.length, 1)
  const released = await alice.callToolJson('release_claims', {
    claim_id: claim.payload.claim_id,
  })
  assert.equal(released.payload.count, 1)
  const bobClaim = await bob.callToolJson('claim_paths', { paths: ['src/a.ts'] })
  assert.equal(bobClaim.payload.agent_id, 'bob')

  const created = await alice.callToolJson('create_task', {
    title: 'Review the change',
    assignee: 'bob',
    tags: ['review'],
  })
  assert.equal(created.payload.status, 'open')
  const taskId = created.payload.task_id
  const bobTasks = await bob.callToolJson('list_tasks', { assignee: 'bob' })
  assert.equal(bobTasks.payload.tasks.length, 1)
  assert.equal(bobTasks.payload.tasks[0].task_id, taskId)
  const updated = await bob.callToolJson('update_task', {
    task_id: taskId,
    status: 'done',
    result: 'looks good',
  })
  assert.equal(updated.payload.status, 'done')
  assert.equal(updated.payload.updated_by, 'bob')
  const doneTasks = await alice.callToolJson('list_tasks', { status: 'done' })
  assert.equal(doneTasks.payload.tasks.length, 1)
  assert.equal(doneTasks.payload.tasks[0].result, 'looks good')
})
