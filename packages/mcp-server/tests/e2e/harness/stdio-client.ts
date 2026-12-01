import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createLineReader } from '../../../src/stdio'

const PKG_ROOT = path.resolve(__dirname, '../../..')
const TSX_CLI = path.resolve(PKG_ROOT, '../../node_modules/tsx/dist/cli.mjs')
const HOOK_FILE = path.resolve(__dirname, 'probe-loopback-hook.mjs')

export interface SpawnMcpClientOptions {
  readonly runtime?: 'tsx' | 'dist'
  readonly env?: Record<string, string | undefined>
  readonly caCertPath?: string
  readonly targetOrigin?: {
    readonly port: number
    readonly hosts: readonly string[]
  }
  readonly requestTimeoutMs?: number
}

export interface JsonRpcErrorPayload {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface JsonRpcResponseFrame {
  readonly jsonrpc: '2.0'
  readonly id: number | string | null
  readonly result?: Record<string, unknown>
  readonly error?: JsonRpcErrorPayload
}

export interface McpToolDescriptor {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
  readonly outputSchema?: Record<string, unknown>
  readonly annotations?: Record<string, unknown>
}

export interface McpStdioClient {
  readonly stderrLines: string[]
  readonly rawStdoutLines: string[]
  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponseFrame>
  notify(method: string, params?: Record<string, unknown>): void
  initialize(protocolVersion?: string): Promise<JsonRpcResponseFrame>
  listTools(): Promise<McpToolDescriptor[]>
  requireTool(name: string): Promise<McpToolDescriptor>
  callTool(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>
  close(): Promise<number>
}

export function spawnMcpClient(options: SpawnMcpClientOptions = {}): McpStdioClient {
  const runtime = options.runtime ?? 'tsx'
  const entryArgs =
    runtime === 'dist'
      ? [path.resolve(PKG_ROOT, 'dist/bin.js')]
      : [TSX_CLI, path.resolve(PKG_ROOT, 'src/bin.ts')]

  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [k, v] of Object.entries(options.env ?? {})) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  if (options.caCertPath) {
    env.NODE_EXTRA_CA_CERTS = options.caCertPath
  }
  if (options.targetOrigin) {
    const hookFlag = `--import=${pathToFileURL(HOOK_FILE).href}`
    env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${hookFlag}` : hookFlag
    env.REBILDER_E2E_TARGET_PORT = String(options.targetOrigin.port)
    env.REBILDER_E2E_TARGET_HOSTS = options.targetOrigin.hosts.join(',')
  }

  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, entryArgs, {
    cwd: PKG_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  })

  const stdoutReader = createLineReader()
  const stderrReader = createLineReader()
  const rawStdoutLines: string[] = []
  const stderrLines: string[] = []
  const pending = new Map<
    number,
    {
      resolve: (frame: JsonRpcResponseFrame) => void
      reject: (err: Error) => void
      timer: NodeJS.Timeout
    }
  >()

  let nextId = 1
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000
  let closed = false

  const exitPromise = new Promise<number>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      closed = true
      for (const line of stderrReader.flush()) stderrLines.push(line)
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`MCP subprocess exited prematurely with code ${String(code)}`))
      }
      pending.clear()
      resolve(code ?? 0)
    })
  })

  child.stderr.on('data', (chunk: Buffer) => {
    for (const line of stderrReader.push(chunk)) {
      stderrLines.push(line)
    }
  })

  child.stdout.on('data', (chunk: Buffer) => {
    for (const line of stdoutReader.push(chunk)) {
      rawStdoutLines.push(line)
      let frame: JsonRpcResponseFrame
      try {
        frame = JSON.parse(line) as JsonRpcResponseFrame
      } catch (err) {
        for (const entry of pending.values()) {
          clearTimeout(entry.timer)
          entry.reject(
            new Error(
              `Non-JSON stdout line emitted by MCP server: ${line} (${err instanceof Error ? err.message : String(err)})`,
            ),
          )
        }
        pending.clear()
        return
      }

      if (typeof frame.id === 'number') {
        const waiter = pending.get(frame.id)
        if (waiter) {
          clearTimeout(waiter.timer)
          pending.delete(frame.id)
          waiter.resolve(frame)
        }
      }
    }
  })

  function sendRaw(payload: Record<string, unknown>): void {
    if (closed || child.stdin.destroyed) {
      throw new Error('Cannot write to closed MCP subprocess stdin')
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  function request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<JsonRpcResponseFrame> {
    const id = nextId
    nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP request "${method}" (id=${id}) timed out after ${requestTimeoutMs}ms`))
      }, requestTimeoutMs)

      pending.set(id, { resolve, reject, timer })
      sendRaw({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      })
    })
  }

  function notify(method: string, params?: Record<string, unknown>): void {
    sendRaw({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    })
  }

  return {
    stderrLines,
    rawStdoutLines,
    request,
    notify,

    async initialize(protocolVersion = '2025-11-25'): Promise<JsonRpcResponseFrame> {
      const res = await request('initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'rebilder-e2e-harness', version: '1.0.0' },
      })
      if (res.error) {
        assert.fail(`MCP initialize failed: ${res.error.code} ${res.error.message}`)
      }
      notify('notifications/initialized')
      return res
    },

    async listTools(): Promise<McpToolDescriptor[]> {
      const res = await request('tools/list')
      if (res.error) {
        assert.fail(`MCP tools/list failed: ${res.error.code} ${res.error.message}`)
      }
      const tools = res.result?.tools
      if (!Array.isArray(tools)) {
        assert.fail('MCP tools/list result did not contain a tools array')
      }
      return tools as McpToolDescriptor[]
    },

    async requireTool(name: string): Promise<McpToolDescriptor> {
      const tools = await this.listTools()
      const found = tools.find((tool) => tool.name === name)
      if (!found) {
        assert.fail(
          `MCP tool "${name}" is not implemented/registered in tools/list (available: ${tools.map((t) => t.name).join(', ')})`,
        )
      }
      return found
    },

    async callTool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      const res = await request('tools/call', { name, arguments: args })
      if (res.error) {
        if (res.error.code === -32602 && /unknown tool/i.test(res.error.message)) {
          assert.fail(`MCP tool "${name}" not implemented: ${res.error.message}`)
        }
        assert.fail(`MCP tools/call("${name}") failed: ${res.error.code} ${res.error.message}`)
      }
      return res.result ?? {}
    },

    async close(): Promise<number> {
      if (!closed) {
        child.stdin.end()
      }
      const timeout = new Promise<number>((resolve) => {
        const t = setTimeout(() => {
          child.kill('SIGKILL')
          resolve(-1)
        }, 5_000)
        void exitPromise.finally(() => clearTimeout(t))
      })
      return Promise.race([exitPromise, timeout])
    },
  }
}
