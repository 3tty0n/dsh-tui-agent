import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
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

  const listed = await runBin(['list', '--json'], { env: { DSH_TUI_INJECT_DIR: inject } })
  assert.equal(listed.code, 0)
  const listResult = parseJsonLine(listed)
  assert.equal(listResult.ok, true)
  assert.equal(listResult.sessions.length, 1)
  assert.equal(listResult.sessions[0].session_id, 'cli-session-0001')

  const textList = await runBin(['list'], { env: { DSH_TUI_INJECT_DIR: inject } })
  assert.equal(textList.code, 0)
  assert.match(textList.stdout, /cli-session-0001/)

  const sent = await runBin(['send', '--json', 'run', 'the', 'tests'], {
    cwd: project,
    env: { DSH_TUI_INJECT_DIR: inject },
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
    env: { DSH_TUI_INJECT_DIR: inject },
  })
  assert.equal(noSubmit.code, 0)
  const noSubmitResult = parseJsonLine(noSubmit)
  assert.equal(noSubmitResult.appended, true)
  assert.equal(noSubmitResult.submitted, false)
  await waitFor(() => mock.received.length === 1)
  assert.deepEqual(mock.received, [{ type: 'prompt.append', text: 'draft' }])

  mock.received.length = 0
  const submitOnly = await runBin(['send', '--json', '--submit-only', '--pid', String(process.pid)], {
    env: { DSH_TUI_INJECT_DIR: inject },
  })
  assert.equal(submitOnly.code, 0)
  assert.equal(parseJsonLine(submitOnly).appended, false)
  await waitFor(() => mock.received.length === 1)
  assert.deepEqual(mock.received, [{ type: 'command.execute', command: 'prompt.submit' }])

  mock.received.length = 0
  const fromStdin = await runBin(['send', '--json', '--cwd', project], {
    env: { DSH_TUI_INJECT_DIR: inject },
    input: 'from stdin\n',
  })
  assert.equal(fromStdin.code, 0)
  await waitFor(() => mock.received.length === 2)
  assert.deepEqual(mock.received[0], { type: 'prompt.append', text: 'from stdin\n' })

  mock.received.length = 0
  const marker = await runBin(['send', '--json', '--cwd', project, '-'], {
    env: { DSH_TUI_INJECT_DIR: inject },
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
    env: { DSH_TUI_INJECT_DIR: inject },
  })
  assert.equal(missing.code, 3)
  const error = parseJsonLine(missing)
  assert.equal(error.ok, false)
  assert.equal(error.error.code, 'SESSION_NOT_FOUND')
  assert.equal(error.error.details.sessions[0].session_id, 'cli-session-0003')

  const human = await runBin(['send', '--cwd', path.join(root, 'other'), 'x'], {
    env: { DSH_TUI_INJECT_DIR: inject },
  })
  assert.equal(human.code, 3)
  assert.match(human.stderr, /SESSION_NOT_FOUND/)
  assert.match(human.stderr, /cli-session-0003/)
})

test('usage and argument errors use expected exit codes', async () => {
  const help = await runBin(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /^dsh-tui-agent \d/)

  const version = await runBin(['--version'])
  assert.equal(version.code, 0)
  assert.match(version.stdout, /^dsh-tui-agent \d/)

  const unknown = await runBin(['bogus'])
  assert.equal(unknown.code, 2)
  assert.match(unknown.stderr, /Unknown command/)

  const badFlag = await runBin(['send', '--bogus', 'hi'])
  assert.equal(badFlag.code, 2)
  assert.match(badFlag.stderr, /Unknown option/)
})
