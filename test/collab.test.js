import assert from 'node:assert/strict'
import test from 'node:test'
import {
  claimPaths,
  createTask,
  getTask,
  listClaims,
  listTasks,
  pruneClaims,
  releaseClaims,
  updateTask,
} from '../src/collab.js'
import { registerAgent, unregisterAgent } from '../src/hub.js'
import { startDashboardServer } from '../src/ui.js'
import { useInjectFixture } from '../support/helpers.js'

test('path claims detect conflicts, expire, filter, and release', async (t) => {
  const { project } = useInjectFixture(t)
  registerAgent({ name: 'alice', kind: 'claude-code', cwd: project })
  registerAgent({ name: 'bob', kind: 'codex', cwd: project })
  t.after(() => {
    unregisterAgent({ name: 'alice' })
    unregisterAgent({ name: 'bob' })
  })

  const first = claimPaths({
    agentId: 'alice',
    paths: ['src/a.ts'],
    cwd: project,
    ttlMs: 5000,
    note: 'edit a',
  })
  assert.match(first.claim_id, /^claim-/)
  assert.equal(first.agent_id, 'alice')
  assert.equal(first.note, 'edit a')
  assert.equal(first.expired, false)
  assert.equal(first.paths.length, 1)
  assert.equal(first.paths[0].endsWith('/src/a.ts'), true)

  assert.throws(
    () => claimPaths({ agentId: 'bob', paths: ['src/a.ts'], cwd: project }),
    (error) =>
      error.code === 'CLAIM_CONFLICT' &&
      Array.isArray(error.details.claims) &&
      error.details.claims[0].agent_id === 'alice',
  )
  const bobClaim = claimPaths({
    agentId: 'bob',
    paths: ['src/b.ts'],
    cwd: project,
    ttlMs: 5000,
  })
  assert.equal(listClaims({ path: 'src/a.ts', cwd: project }).length, 1)
  assert.equal(listClaims({ path: 'src', cwd: project }).length, 2)
  assert.equal(listClaims({ agentId: 'bob' }).length, 1)

  const released = releaseClaims({ agentId: 'alice', claimId: first.claim_id })
  assert.equal(released.count, 1)
  assert.equal(listClaims({ agentId: 'alice' }).length, 0)
  const reclaim = claimPaths({ agentId: 'bob', paths: ['src/a.ts'], cwd: project, ttlMs: 5000 })
  assert.equal(reclaim.agent_id, 'bob')
  const releasedAll = releaseClaims({ agentId: 'bob', all: true })
  assert.equal(releasedAll.count, 2)
  assert.equal(listClaims().length, 0)

  const shortLived = claimPaths({
    agentId: 'alice',
    paths: ['short-lived.txt'],
    cwd: project,
    ttlMs: 20,
  })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(listClaims().length, 0)
  const expiredList = listClaims({ includeExpired: true })
  assert.equal(expiredList.length, 1)
  assert.equal(expiredList[0].claim_id, shortLived.claim_id)
  assert.equal(expiredList[0].expired, true)
  assert.equal(pruneClaims(), 1)
  assert.equal(listClaims({ includeExpired: true }).length, 0)
})

test('tasks support create, update, filters, and metadata', (t) => {
  const { project } = useInjectFixture(t)
  const task = createTask({
    createdBy: 'alice',
    title: 'Fix the tests',
    description: 'Make the suite green',
    assignee: 'bob',
    tags: ['bug', 'p1'],
  })
  assert.match(task.task_id, /^task-/)
  assert.equal(task.status, 'open')
  assert.equal(task.created_by, 'alice')
  assert.equal(task.assignee, 'bob')
  assert.deepEqual(task.tags, ['bug', 'p1'])

  const started = updateTask({
    updatedBy: 'bob',
    taskId: task.task_id,
    status: 'in_progress',
  })
  assert.equal(started.status, 'in_progress')
  assert.equal(started.updated_by, 'bob')
  assert.equal(started.assignee, 'bob')

  const done = updateTask({
    updatedBy: 'bob',
    taskId: task.task_id,
    status: 'done',
    result: 'all tests pass',
  })
  assert.equal(done.status, 'done')
  assert.equal(done.result, 'all tests pass')
  assert.equal(getTask({ taskId: task.task_id }).status, 'done')

  createTask({ createdBy: 'alice', title: 'Second task' })
  assert.equal(listTasks({ status: 'done' }).length, 1)
  assert.equal(listTasks({ assignee: 'bob' }).length, 1)
  assert.equal(listTasks({ createdBy: 'alice' }).length, 2)
  assert.equal(listTasks({ limit: 1 }).length, 1)
  assert.throws(
    () => createTask({ createdBy: 'alice', title: 'Bad', status: 'bogus' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  assert.throws(
    () => updateTask({ updatedBy: 'alice', taskId: 'task-missing', status: 'done' }),
    (error) => error.code === 'TASK_NOT_FOUND',
  )
})

test('read-only dashboard serves state JSON and HTML', async (t) => {
  const { project } = useInjectFixture(t)
  registerAgent({ name: 'alice', kind: 'claude-code', cwd: project })
  t.after(() => unregisterAgent({ name: 'alice' }))
  createTask({ createdBy: 'alice', title: 'Dashboard task' })
  claimPaths({ agentId: 'alice', paths: ['dashboard.txt'], cwd: project })

  const dashboard = await startDashboardServer({ host: '127.0.0.1', port: 0 })
  t.after(() => dashboard.close())
  const stateResponse = await fetch(`${dashboard.url}api/state`)
  assert.equal(stateResponse.status, 200)
  const state = await stateResponse.json()
  assert.ok(typeof state.generated_at === 'string')
  assert.ok(state.agents.some((agent) => agent.agent_id === 'alice'))
  assert.ok(state.tasks.some((task) => task.title === 'Dashboard task'))
  assert.ok(state.claims.some((claim) => claim.paths.some((value) => value.endsWith('/dashboard.txt'))))
  assert.ok(Array.isArray(state.messages))

  const htmlResponse = await fetch(dashboard.url)
  assert.equal(htmlResponse.status, 200)
  assert.match(htmlResponse.headers.get('content-type'), /text\/html/)
  const html = await htmlResponse.text()
  assert.match(html, /mcp-agent-postbox/)
  assert.match(html, /\/api\/state/)

  const missing = await fetch(`${dashboard.url}nope`)
  assert.equal(missing.status, 404)
})
