import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BIN = fileURLToPath(new URL('../bin/dsh-tui-agent.js', import.meta.url))

export function useInjectFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tui-agent-'))
  const inject = path.join(root, 'inject')
  const project = path.join(root, 'project')
  fs.mkdirSync(inject)
  fs.mkdirSync(project)
  const previous = process.env.DSH_TUI_INJECT_DIR
  process.env.DSH_TUI_INJECT_DIR = inject
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_TUI_INJECT_DIR
    else process.env.DSH_TUI_INJECT_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, inject, project }
}

export async function startMockSession(injectDir, options) {
  const { sessionId, cwd, pid = process.pid, startedAt = Date.now(), writeRecord = true } = options
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-tui-agent-test-${sessionId}`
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
