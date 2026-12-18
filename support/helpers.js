import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BIN = fileURLToPath(new URL('../bin/mcp-agent-postbox.js', import.meta.url))

export function useInjectFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-agent-postbox-'))
  const inject = path.join(root, 'inject')
  const project = path.join(root, 'project')
  const hub = path.join(root, 'hub')
  const dshHome = path.join(root, 'dsh')
  fs.mkdirSync(inject)
  fs.mkdirSync(project)
  const previous = {
    AGENT_POSTBOX_INJECT_DIR: process.env.AGENT_POSTBOX_INJECT_DIR,
    AGENT_POSTBOX_HUB_DIR: process.env.AGENT_POSTBOX_HUB_DIR,
    DSH_HOME: process.env.DSH_HOME,
  }
  process.env.AGENT_POSTBOX_INJECT_DIR = inject
  process.env.AGENT_POSTBOX_HUB_DIR = hub
  process.env.DSH_HOME = dshHome
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, inject, project, hub, dshHome }
}

export async function startMockSession(injectDir, options) {
  const { sessionId, cwd, pid = process.pid, startedAt = Date.now(), writeRecord = true } = options
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\mcp-agent-postbox-test-${sessionId}`
      : path.join(injectDir, `${sessionId.slice(0, 8)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`)
  const received = []
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.trim() !== '') received.push(JSON.parse(line))
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  const record = { pid, sessionId, cwd, socketPath, startedAt }
  if (writeRecord) {
    const file = path.join(injectDir, 'servers.json')
    let records = []
    try {
      records = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {}
    records = records.filter((entry) => entry.sessionId !== sessionId)
    records.push(record)
    fs.writeFileSync(file, JSON.stringify(records, null, 2))
  }
  return {
    record,
    socketPath,
    received,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
      if (process.platform !== 'win32') {
        try {
          fs.unlinkSync(socketPath)
        } catch {}
      }
    },
  }
}

export function writeServersFile(injectDir, records) {
  fs.writeFileSync(path.join(injectDir, 'servers.json'), JSON.stringify(records, null, 2))
}

export function runBin(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    if (options.input === undefined) child.stdin.end()
    else child.stdin.end(options.input)
  })
}

export async function startMcpProcess(args, options = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp', ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdoutBuffer = ''
  let stderr = ''
  let nextId = 1
  const pending = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk
    let newline
    while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, newline)
      stdoutBuffer = stdoutBuffer.slice(newline + 1)
      if (line.trim() === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const entry = pending.get(message.id)
        pending.delete(message.id)
        entry.resolve(message)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  child.on('error', (error) => {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  })
  child.on('close', () => {
    for (const entry of pending.values()) entry.reject(new Error(`MCP process exited: ${stderr}`))
    pending.clear()
  })
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`,
      )
    })
  }
  function notify(method, params) {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })}\n`,
    )
  }
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  if (init.error !== undefined) {
    child.kill()
    throw new Error(`MCP initialize failed: ${init.error.message}`)
  }
  notify('notifications/initialized')
  async function callTool(name, argumentsObject = {}) {
    const response = await request('tools/call', { name, arguments: argumentsObject })
    if (response.error !== undefined) {
      const error = new Error(response.error.message)
      error.rpc = response.error
      throw error
    }
    return response.result
  }
  async function callToolJson(name, argumentsObject = {}) {
    const result = await callTool(name, argumentsObject)
    return { result, payload: JSON.parse(result.content[0].text) }
  }
  async function close() {
    if (child.exitCode !== null) return { code: child.exitCode, stderr }
    child.stdin.end()
    return await new Promise((resolve) => {
      child.once('close', (code) => resolve({ code, stderr }))
    })
  }
  return {
    child,
    request,
    notify,
    callTool,
    callToolJson,
    close,
    get stderr() {
      return stderr
    },
  }
}

export async function waitFor(predicate, options = {}) {
  const timeoutMs = options.timeoutMs === undefined ? 1000 : options.timeoutMs
  const intervalMs = options.intervalMs === undefined ? 10 : options.intervalMs
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  if (!predicate()) throw new Error('waitFor timed out')
}
