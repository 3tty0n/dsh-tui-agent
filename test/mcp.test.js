import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runBin, startMockSession, useInjectFixture, waitFor } from '../support/helpers.js'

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
    env: { DSH_TUI_INJECT_DIR: inject },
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
  assert.equal(init.serverInfo.name, 'dsh-tui')
  assert.equal(init.serverInfo.version, pkg.version)
  assert.deepEqual(init.capabilities.tools, { listChanged: false })
  assert.match(init.instructions, /list_sessions/)

  const tools = byId.get(2).result.tools
  assert.deepEqual(tools.map((tool) => tool.name), ['list_sessions', 'send_message'])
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
    env: { DSH_TUI_INJECT_DIR: inject },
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
