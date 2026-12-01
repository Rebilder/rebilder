import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  spawnMcpClient,
  startMockApiServer,
  startMockTargetOrigin,
  type McpStdioClient,
  type MockApiServer,
  type MockTargetOrigin,
} from './harness'

describe('packages/mcp-server E2E smoke harness', () => {
  const serversToClose: Array<{ close(): Promise<void> }> = []
  const clientsToClose: McpStdioClient[] = []

  afterEach(async () => {
    while (clientsToClose.length > 0) {
      const client = clientsToClose.pop()
      if (client) await client.close()
    }
  })

  afterAll(async () => {
    while (serversToClose.length > 0) {
      const srv = serversToClose.pop()
      if (srv) await srv.close()
    }
  })

  it('speaks newline-delimited JSON-RPC 2.0 over stdio and hits the ephemeral HTTPS index mock', async () => {
    const mockApi: MockApiServer = await startMockApiServer()
    serversToClose.push(mockApi)

    const client = spawnMcpClient({
      runtime: 'tsx',
      env: {
        REBILDER_API_URL: mockApi.baseUrl,
      },
      caCertPath: mockApi.caCertPath,
    })
    clientsToClose.push(client)

    const init = await client.initialize()
    expect(init.result).toMatchObject({
      serverInfo: { name: '@rebilder/mcp-server' },
    })

    const tools = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['scan_url', 'explain_check', 'get_index_entry']),
    )

    const explain = await client.callTool('explain_check', {
      check_id: 'retrievability.reachable',
    })
    expect(explain.isError).not.toBe(true)

    const indexResult = await client.callTool('get_index_entry', { domain: 'shop.example' })
    expect(indexResult.isError).not.toBe(true)
    expect(mockApi.requests).toHaveLength(1)
    expect(mockApi.requests[0]).toMatchObject({
      method: 'GET',
      path: '/api/public/index/shop.example',
    })

    await expect(client.requireTool('nonexistent_e2e_tool')).rejects.toThrow(
      /MCP tool "nonexistent_e2e_tool" is not implemented\/registered/,
    )

    const exitCode = await client.close()
    expect(exitCode).toBe(0)
    expect(client.rawStdoutLines.length).toBeGreaterThanOrEqual(4)
    for (const line of client.rawStdoutLines) {
      expect(() => JSON.parse(line)).not.toThrow()
    }
    expect(client.stderrLines.some((line) => line.includes('ready on stdio'))).toBe(true)
  })

  it('supports subprocess probeStrict scanning against an ephemeral local target origin via probe-loopback-hook', async () => {
    const mockApi: MockApiServer = await startMockApiServer()
    serversToClose.push(mockApi)

    const targetOrigin: MockTargetOrigin = await startMockTargetOrigin(['shop.example'])
    serversToClose.push(targetOrigin)

    targetOrigin.setPage('shop.example', '/', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<!doctype html><html><head><title>Shop Example</title></head><body><h1>Shop Example</h1><p>Open daily.</p></body></html>',
    })
    targetOrigin.setPage('shop.example', '/robots.txt', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: 'User-agent: *\nAllow: /\n',
    })
    targetOrigin.setPage('shop.example', '/llms.txt', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: '# Shop Example\n\n> Store summary.\n',
    })

    const client = spawnMcpClient({
      runtime: 'tsx',
      env: {
        REBILDER_API_URL: mockApi.baseUrl,
      },
      caCertPath: mockApi.caCertPath,
      targetOrigin: {
        port: targetOrigin.port,
        hosts: targetOrigin.hosts,
      },
    })
    clientsToClose.push(client)

    await client.initialize()
    const scanRes = await client.callTool('scan_url', { url: 'https://shop.example/' })
    expect(scanRes.isError).not.toBe(true)
    expect(targetOrigin.requests.length).toBeGreaterThanOrEqual(1)

    // Real SSRF guard still blocks literal loopback targets even with the hook active
    const ssrfBlocked = await client.callTool('scan_url', { url: 'http://127.0.0.1/' })
    expect(ssrfBlocked.isError).toBe(true)

    const exitCode = await client.close()
    expect(exitCode).toBe(0)
  })
})
