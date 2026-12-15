import process from 'node:process'
import readline from 'node:readline'
import {
  AgentError,
  errorPayload,
  listSessions,
  publicSession,
  resolveTarget,
  sendToTarget,
} from './channel.js'
import { VERSION } from './version.js'

const PROTOCOL_VERSION = '2025-06-18'

export class RpcError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RpcError'
    this.code = code
  }
}

const MCP_TOOLS = [
  {
    name: 'list_sessions',
    description:
      'List running dsh-tui terminal sessions that accept injected prompts. Reads dsh-tui\'s local session discovery file and omits stale entries. Each session has session_id, pid, cwd, socket_path, started_at, and live.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Only return sessions whose working directory equals this path (resolved through symlinks).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description:
      'Send a prompt or instruction to a running dsh-tui session by appending text to that session\'s TUI prompt input and submitting it (by default). This uses dsh-tui\'s local injection socket; delivery is one-way, so no reply, completion, or model output is returned. Target with session_id, pid, or cwd; with none, the session whose cwd matches this server process\'s working directory is used. If multiple sessions match, call list_sessions and pass session_id. Returns a JSON receipt once the socket write completes.',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'Text to append to the target session\'s prompt input. Must contain non-whitespace and fit within 1 MiB of UTF-8.',
        },
        session_id: {
          type: 'string',
          description: 'Target session id (exact, or a unique prefix of at least 4 characters).',
        },
        pid: {
          type: 'integer',
          description: 'Target dsh-tui process id.',
        },
        cwd: {
          type: 'string',
          description: 'Target session working directory (exact match after resolving symlinks).',
        },
        submit: {
          type: 'boolean',
          description: 'Submit the prompt after appending. Default true; false only places text in the input box without sending it.',
          default: true,
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
]

const MCP_INSTRUCTIONS =
  'dsh-tui runs interactive terminal sessions. Use list_sessions to discover live sessions, then send_message to type a prompt into one and submit it. Injection is one-way: the session\'s reply and completion are not returned to this tool.'

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested)) return requested
  return PROTOCOL_VERSION
}

function toolResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
}

function toolError(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true }
}

function validateSendMessageArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new AgentError('INVALID_ARGUMENT', 'Arguments must be an object')
  }
  const allowed = new Set(['message', 'session_id', 'pid', 'cwd', 'submit'])
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new AgentError('INVALID_ARGUMENT', `Unknown argument: ${key}`)
  }
  if (typeof args.message !== 'string') {
    throw new AgentError('INVALID_ARGUMENT', 'message must be a string')
  }
  if (args.session_id !== undefined && typeof args.session_id !== 'string') {
    throw new AgentError('INVALID_ARGUMENT', 'session_id must be a string')
  }
  if (args.pid !== undefined && (typeof args.pid !== 'number' || !Number.isInteger(args.pid) || args.pid <= 0)) {
    throw new AgentError('INVALID_ARGUMENT', 'pid must be a positive integer')
  }
  if (args.cwd !== undefined && typeof args.cwd !== 'string') {
    throw new AgentError('INVALID_ARGUMENT', 'cwd must be a string')
  }
  if (args.submit !== undefined && typeof args.submit !== 'boolean') {
    throw new AgentError('INVALID_ARGUMENT', 'submit must be a boolean')
  }
  return {
    message: args.message,
    sessionId: args.session_id,
    pid: args.pid,
    cwd: args.cwd,
    submit: args.submit === undefined ? true : args.submit,
  }
}

async function callTool(name, args) {
  if (name === 'list_sessions') {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new AgentError('INVALID_ARGUMENT', 'Arguments must be an object')
    }
    for (const key of Object.keys(args)) {
      if (key !== 'cwd') throw new AgentError('INVALID_ARGUMENT', `Unknown argument: ${key}`)
    }
    if (args.cwd !== undefined && typeof args.cwd !== 'string') {
      throw new AgentError('INVALID_ARGUMENT', 'cwd must be a string')
    }
    const sessions = listSessions(args.cwd === undefined ? {} : { cwd: args.cwd }).map(publicSession)
    return toolResult({ sessions })
  }
  if (name === 'send_message') {
    const input = validateSendMessageArgs(args)
    const target = resolveTarget({ sessionId: input.sessionId, pid: input.pid, cwd: input.cwd })
    await sendToTarget(target, { text: input.message, submit: input.submit })
    return toolResult({
      ok: true,
      session: publicSession(target),
      appended: true,
      submitted: input.submit,
    })
  }
  throw new RpcError(-32602, `Unknown tool: ${name}`)
}

export async function handleRpcRequest(method, params) {
  if (method === 'initialize') {
    return {
      protocolVersion: negotiateProtocolVersion(params && params.protocolVersion),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'dsh-tui', version: VERSION },
      instructions: MCP_INSTRUCTIONS,
    }
  }
  if (method === 'ping') return {}
  if (method === 'tools/list') return { tools: MCP_TOOLS }
  if (method === 'tools/call') {
    if (params === null || typeof params !== 'object' || typeof params.name !== 'string') {
      throw new RpcError(-32602, 'tools/call requires a tool name')
    }
    try {
      return await callTool(params.name, params.arguments === undefined ? {} : params.arguments)
    } catch (error) {
      if (error instanceof RpcError) throw error
      return toolError(errorPayload(error))
    }
  }
  if (method === 'resources/list') return { resources: [] }
  if (method === 'resources/templates/list') return { resourceTemplates: [] }
  if (method === 'prompts/list') return { prompts: [] }
  if (method === 'logging/setLevel') return {}
  throw new RpcError(-32601, `Method not found: ${method}`)
}

export async function runMcp(io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }) {
  const rl = readline.createInterface({ input: io.stdin, crlfDelay: Infinity })
  let chain = Promise.resolve()

  const send = (message) => {
    io.stdout.write(`${JSON.stringify(message)}\n`)
  }

  const handleLine = async (line) => {
    const trimmed = line.trim()
    if (trimmed === '') return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
      return
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
    const id = hasId ? message.id : null
    const method = message.method
    if (!hasId) {
      // Notifications need no response.
      return
    }
    if (typeof method !== 'string') {
      send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: method must be a string' } })
      return
    }
    try {
      const result = await handleRpcRequest(method, message.params)
      send({ jsonrpc: '2.0', id, result })
    } catch (error) {
      if (error instanceof RpcError) {
        send({ jsonrpc: '2.0', id, error: { code: error.code, message: error.message } })
      } else {
        const payload = errorPayload(error)
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: payload.message, data: { code: payload.code } } })
      }
    }
  }

  rl.on('line', (line) => {
    chain = chain.then(() => handleLine(line)).catch((error) => {
      io.stderr.write(`dsh-tui-agent: mcp error: ${error instanceof Error ? error.stack || error.message : String(error)}\n`)
    })
  })

  await new Promise((resolve) => {
    rl.once('close', () => {
      chain.then(resolve, resolve)
    })
  })
}
