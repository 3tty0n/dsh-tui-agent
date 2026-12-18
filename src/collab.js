import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { AgentError, normalizePath } from './channel.js'
import {
  hubDir,
  validateAgentName,
  validateLimit,
} from './hub.js'

export const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000
export const MAX_CLAIM_TTL_MS = 24 * 60 * 60 * 1000
export const TASK_STATUSES = ['open', 'in_progress', 'blocked', 'done', 'cancelled']
const TASK_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/
const TASK_ID_PATTERN = /^task-[A-Za-z0-9._-]+$/
const CLAIM_ID_PATTERN = /^claim-[A-Za-z0-9._-]+$/

function iso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`
}

function claimsDir() {
  return path.join(hubDir(), 'claims')
}

function tasksDir() {
  return path.join(hubDir(), 'tasks')
}

function ensureCollab() {
  for (const directory of [claimsDir(), tasksDir()]) {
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

function pathsOverlap(a, b) {
  return a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`)
}

function normalizeClaimPaths(paths, cwd) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 64) {
    throw new AgentError('INVALID_ARGUMENT', 'paths must be an array of 1-64 paths')
  }
  const normalized = []
  for (const candidate of paths) {
    if (typeof candidate !== 'string' || candidate.trim() === '') {
      throw new AgentError('INVALID_ARGUMENT', 'each path must be a non-empty string')
    }
    const value = normalizePath(path.resolve(cwd, candidate))
    if (!normalized.includes(value)) normalized.push(value)
  }
  return normalized
}

function validateClaimTtl(ttlMs) {
  if (ttlMs === undefined || ttlMs === null) return DEFAULT_CLAIM_TTL_MS
  if (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_CLAIM_TTL_MS) {
    throw new AgentError('INVALID_ARGUMENT', `ttl_ms must be an integer between 1 and ${MAX_CLAIM_TTL_MS}`)
  }
  return ttlMs
}

export function publicClaim(record, now = Date.now()) {
  return {
    claim_id: record.id,
    agent_id: record.agentId,
    paths: record.paths,
    note: record.note ?? null,
    created_at: iso(record.createdAt),
    expires_at: iso(record.expiresAt),
    expired: typeof record.expiresAt === 'number' && record.expiresAt <= now,
  }
}

function loadClaims() {
  let files
  try {
    files = fs.readdirSync(claimsDir())
  } catch {
    return []
  }
  const claims = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const record = readJson(path.join(claimsDir(), file))
    if (record === null || typeof record.id !== 'string' || typeof record.agentId !== 'string') continue
    if (!Array.isArray(record.paths) || typeof record.expiresAt !== 'number') continue
    claims.push(record)
  }
  return claims
}

export function claimPaths({
  agentId,
  paths,
  cwd = process.cwd(),
  ttlMs,
  note,
}) {
  validateAgentName(agentId)
  const normalized = normalizeClaimPaths(paths, cwd)
  const ttl = validateClaimTtl(ttlMs)
  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 1024)) {
    throw new AgentError('INVALID_ARGUMENT', 'note must be a string up to 1024 characters')
  }
  ensureCollab()
  const now = Date.now()
  const active = loadClaims().filter((claim) => claim.expiresAt > now)
  const conflicts = []
  const conflictingPaths = new Set()
  for (const claim of active) {
    if (claim.agentId === agentId) continue
    for (const claimedPath of claim.paths) {
      for (const wanted of normalized) {
        if (pathsOverlap(claimedPath, wanted)) {
          conflicts.push(claim)
          conflictingPaths.add(wanted)
        }
      }
    }
  }
  if (conflicts.length > 0) {
    const uniqueConflicts = [...new Map(conflicts.map((claim) => [claim.id, claim])).values()]
    throw new AgentError(
      'CLAIM_CONFLICT',
      `Path is already claimed by ${[...new Set(uniqueConflicts.map((claim) => claim.agentId))].join(', ')}`,
      { claims: uniqueConflicts.map((claim) => publicClaim(claim, now)), paths: [...conflictingPaths] },
    )
  }
  const record = {
    id: newId('claim'),
    agentId,
    paths: normalized,
    note: note ?? null,
    createdAt: now,
    updatedAt: now,
    expiresAt: now + ttl,
  }
  writeJsonAtomic(path.join(claimsDir(), `${record.id}.json`), record)
  return publicClaim(record, now)
}

export function releaseClaims({ agentId, claimId, all = false }) {
  validateAgentName(agentId)
  if (typeof all !== 'boolean') {
    throw new AgentError('INVALID_ARGUMENT', 'all must be a boolean')
  }
  if (!all && (typeof claimId !== 'string' || !CLAIM_ID_PATTERN.test(claimId))) {
    throw new AgentError('INVALID_ARGUMENT', 'Specify claim_id or all: true')
  }
  ensureCollab()
  const now = Date.now()
  const released = []
  if (all) {
    for (const claim of loadClaims()) {
      if (claim.agentId !== agentId) continue
      fs.rmSync(path.join(claimsDir(), `${claim.id}.json`), { force: true })
      released.push(publicClaim(claim, now))
    }
  } else {
    const file = path.join(claimsDir(), `${claimId}.json`)
    const claim = readJson(file)
    if (claim === null || claim.id !== claimId) {
      throw new AgentError('CLAIM_NOT_FOUND', `No claim recorded with id: ${claimId}`)
    }
    if (claim.agentId !== agentId) {
      throw new AgentError('INVALID_ARGUMENT', `Claim ${claimId} belongs to ${claim.agentId}`)
    }
    fs.rmSync(file, { force: true })
    released.push(publicClaim(claim, now))
  }
  return { ok: true, released, count: released.length }
}

export function listClaims({
  includeExpired = false,
  agentId,
  path: filterPath,
  cwd = process.cwd(),
} = {}) {
  if (typeof includeExpired !== 'boolean') {
    throw new AgentError('INVALID_ARGUMENT', 'include_expired must be a boolean')
  }
  if (agentId !== undefined) validateAgentName(agentId)
  let wanted = null
  if (filterPath !== undefined) {
    if (typeof filterPath !== 'string' || filterPath.trim() === '') {
      throw new AgentError('INVALID_ARGUMENT', 'path must be a non-empty string')
    }
    wanted = normalizePath(path.resolve(cwd, filterPath))
  }
  const now = Date.now()
  return loadClaims()
    .filter((claim) => includeExpired || claim.expiresAt > now)
    .filter((claim) => agentId === undefined || claim.agentId === agentId)
    .filter(
      (claim) =>
        wanted === null ||
        claim.paths.some((claimedPath) => pathsOverlap(claimedPath, wanted)),
    )
    .map((claim) => publicClaim(claim, now))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
}

export function pruneClaims() {
  ensureCollab()
  const now = Date.now()
  let removed = 0
  for (const claim of loadClaims()) {
    if (claim.expiresAt <= now) {
      fs.rmSync(path.join(claimsDir(), `${claim.id}.json`), { force: true })
      removed++
    }
  }
  return removed
}

function validateTaskStatus(status) {
  if (!TASK_STATUSES.includes(status)) {
    throw new AgentError(
      'INVALID_ARGUMENT',
      `status must be one of ${TASK_STATUSES.join(', ')}`,
    )
  }
  return status
}

function validateTags(tags) {
  if (tags === undefined || tags === null) return []
  if (!Array.isArray(tags) || tags.length > 16) {
    throw new AgentError('INVALID_ARGUMENT', 'tags must be an array of at most 16 strings')
  }
  const result = []
  for (const tag of tags) {
    if (typeof tag !== 'string' || !TASK_TAG_PATTERN.test(tag)) {
      throw new AgentError('INVALID_ARGUMENT', `Invalid task tag: ${String(tag)}`)
    }
    if (!result.includes(tag)) result.push(tag)
  }
  return result
}

function validateTaskText(value, label, maxLength, { allowEmpty = false } = {}) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '') || value.length > maxLength) {
    throw new AgentError(
      'INVALID_ARGUMENT',
      `${label} must be a non-empty string up to ${maxLength} characters`,
    )
  }
  return value
}

export function publicTask(record) {
  return {
    task_id: record.id,
    title: record.title,
    description: record.description ?? null,
    status: record.status,
    assignee: record.assignee ?? null,
    created_by: record.createdBy,
    tags: Array.isArray(record.tags) ? record.tags : [],
    created_at: iso(record.createdAt),
    updated_at: iso(record.updatedAt),
    updated_by: record.updatedBy,
    result: record.result ?? null,
  }
}

function taskFile(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) {
    throw new AgentError('INVALID_ARGUMENT', 'task_id must be a task id')
  }
  return path.join(tasksDir(), `${taskId}.json`)
}

export function createTask({
  createdBy,
  title,
  description,
  assignee,
  tags,
  status = 'open',
}) {
  validateAgentName(createdBy)
  const cleanTitle = validateTaskText(title, 'title', 200)
  const cleanDescription = validateTaskText(description, 'description', 10000, { allowEmpty: true })
  if (assignee !== undefined && assignee !== null) validateAgentName(assignee)
  const cleanTags = validateTags(tags)
  const cleanStatus = validateTaskStatus(status)
  ensureCollab()
  const now = Date.now()
  const record = {
    id: newId('task'),
    title: cleanTitle,
    description: cleanDescription,
    status: cleanStatus,
    assignee: assignee ?? null,
    createdBy,
    tags: cleanTags,
    createdAt: now,
    updatedAt: now,
    updatedBy: createdBy,
    result: null,
  }
  writeJsonAtomic(taskFile(record.id), record)
  return publicTask(record)
}

export function updateTask({
  updatedBy,
  taskId,
  title,
  description,
  assignee,
  status,
  result,
}) {
  validateAgentName(updatedBy)
  const file = taskFile(taskId)
  const record = readJson(file)
  if (record === null || record.id !== taskId) {
    throw new AgentError('TASK_NOT_FOUND', `No task recorded with id: ${taskId}`)
  }
  if (title !== undefined) record.title = validateTaskText(title, 'title', 200)
  if (description !== undefined) {
    record.description = validateTaskText(description, 'description', 10000, { allowEmpty: true })
  }
  if (assignee !== undefined) {
    if (assignee !== null) validateAgentName(assignee)
    record.assignee = assignee
  }
  if (status !== undefined) record.status = validateTaskStatus(status)
  if (result !== undefined) {
    record.result = validateTaskText(result, 'result', 10000, { allowEmpty: true })
  }
  record.updatedAt = Date.now()
  record.updatedBy = updatedBy
  writeJsonAtomic(file, record)
  return publicTask(record)
}

export function getTask({ taskId }) {
  const file = taskFile(taskId)
  const record = readJson(file)
  if (record === null || record.id !== taskId) {
    throw new AgentError('TASK_NOT_FOUND', `No task recorded with id: ${taskId}`)
  }
  return publicTask(record)
}

export function listTasks({
  status,
  assignee,
  createdBy,
  limit = 50,
} = {}) {
  validateLimit(limit)
  if (status !== undefined) validateTaskStatus(status)
  if (assignee !== undefined) validateAgentName(assignee)
  if (createdBy !== undefined) validateAgentName(createdBy)
  let files
  try {
    files = fs.readdirSync(tasksDir())
  } catch {
    return []
  }
  const tasks = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const record = readJson(path.join(tasksDir(), file))
    if (record === null || typeof record.id !== 'string') continue
    if (status !== undefined && record.status !== status) continue
    if (assignee !== undefined && record.assignee !== assignee) continue
    if (createdBy !== undefined && record.createdBy !== createdBy) continue
    tasks.push(record)
  }
  return tasks
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map(publicTask)
}
