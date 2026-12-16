import { expect, it, vi } from 'vitest'
import { handleRequest, type GatewayConfig } from '../src'

const site = 'https://shop.example'
const url = site + '/.well-known/ucp'
function custom() {
  const handoff = vi.fn(async () => null)
  const ask = vi.fn(async () =>
    Response.json(
      { answer: 'A trail pack costs $22.' },
      { headers: { link: '</catalog>; rel="related"' } },
    ),
  )
  const checkoutDiscovery = vi.fn(() => ({ storeId: site, requireVerified: false }))
  const protocols = Object.assign(handoff, { checkoutDiscovery })
  const config: GatewayConfig = {
    ask,
    storeId: site,
    protocols,
    llmsTxt: true,
    askPage: true,
    askPath: '/questions',
  }
  return { config, handoff, ask, checkoutDiscovery }
}
const read = async (config: GatewayConfig, path: string) =>
  (await handleRequest(new Request(site + path), config))!
it('links to the read-only checkout description without invoking a handoff', async () => {
  const { config, handoff, ask } = custom()
  expect(await (await read(config, '/llms.txt')).text()).toContain(url)
  expect(await (await read(config, '/questions')).text()).toContain(url)
  const reply = await read(config, '/questions?q=price')
  expect(reply.headers.get('link')).toContain('<' + url + '>; rel="service-desc"')
  expect(reply.headers.get('link')).toContain('</catalog>')
  expect(await reply.json()).toEqual({ answer: 'A trail pack costs $22.' })
  expect(ask).toHaveBeenCalledTimes(1)
  expect(handoff).not.toHaveBeenCalled()
})
it('drops a former capability on the next request, including the cached directory', async () => {
  const { config, checkoutDiscovery } = custom()
  expect(await (await read(config, '/llms.txt')).text()).toContain(url)
  checkoutDiscovery.mockReturnValue({ storeId: site, requireVerified: true })
  expect(await (await read(config, '/llms.txt')).text()).toContain('verified')
  config.protocols = undefined
  expect(await (await read(config, '/llms.txt')).text()).not.toContain(url)
  expect((await read(config, '/questions?q=price')).headers.get('link')).not.toContain(url)
})
it('omits checkout on an explicit opt-out, errors and connection checks', async () => {
  const { config } = custom()
  const path = '/questions?q=price'
  const disabled = await read({ ...config, checkoutDiscovery: false }, path)
  expect(disabled.headers.get('link')).not.toContain(url)
  const failed = await read(
    { ...config, ask: async () => Response.json({}, { status: 403 }) },
    path,
  )
  expect(failed.headers.get('link')).toBeNull()
  const probe = await handleRequest(
    new Request(site + path, { headers: { 'x-rebilder-connect': 'a'.repeat(32) } }),
    config,
  )
  expect(probe?.headers.get('link') ?? '').not.toContain(url)
})
it('ignores other sites and missing or failing capabilities', async () => {
  const { config, checkoutDiscovery } = custom()
  checkoutDiscovery.mockReturnValue({ storeId: 'https://other.example', requireVerified: false })
  expect(await (await read(config, '/questions')).text()).not.toContain(url)
  checkoutDiscovery.mockImplementation(() => {
    throw new Error()
  })
  expect(await (await read(config, '/questions')).text()).not.toContain(url)
  config.protocols = async () => null
  expect(await (await read(config, '/questions')).text()).not.toContain(url)
})
