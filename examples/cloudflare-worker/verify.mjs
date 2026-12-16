/** Read the same public URLs a visitor can open. Never needs an API key. */
import { readFileSync } from 'node:fs'

async function check() {
  const config = JSON.parse(readFileSync(new URL('./rebilder-site.json', import.meta.url), 'utf8'))
  const domain = config.vars?.REBILDER_DOMAIN
  const path = config.vars?.REBILDER_ASK_PATH
  if (
    typeof domain !== 'string' ||
    !/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(domain) ||
    config.route !== domain + '/*' ||
    !['/ask', '/ask-this-site'].includes(path)
  ) {
    throw Error('Check the domain, route and question path in rebilder-site.json.')
  }
  const base = 'https://' + domain
  const read = async (route, accept, chat = false) => {
    const response = await fetch(base + route, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: {
        accept,
        'user-agent': chat
          ? 'rebilder-install-check/1.0 ChatGPT-User/1.0'
          : 'rebilder-install-check/1.0',
      },
    })
    if (response.status >= 300 && response.status < 400)
      throw Error('The address redirects. Use the final public hostname.')
    if (!response.ok)
      throw Error(
        `${route.split('?')[0]} returned HTTP ${response.status}. Check the route and Worker settings.`,
      )
    return response
  }
  const browser = await read('/', 'text/html')
  if (!browser.headers.get('content-type')?.includes('text/html'))
    throw Error('The home page did not return HTML for a browser.')
  await browser.body?.cancel()
  console.log('Browser home page is available.')
  const chat = await read('/', 'text/html', true)
  let homepageIssue = ''
  if (chat.headers.get('x-rebilder-path') === 'markdown') {
    const body = await chat.text()
    console.log('Chat reader receives a page copy.')
    if (
      !chat.headers.get('link')?.includes(`<${path}>; rel="service-desc"`) ||
      !body.includes(base + path + '?q=')
    ) {
      homepageIssue = 'No question link on the home page. Run npm run connect and check REBILDER_DOMAIN.'
    }
  } else {
    await chat.body?.cancel()
    homepageIssue =
      'No home page copy. Check the proxied record and Worker route. Include a title and at least 80 characters of main text in the HTML before scripts run.'
  }
  if (homepageIssue) {
    console.warn(homepageIssue)
    console.log('Checking the question page separately.')
  }
  const address = path + '?q=What+can+I+do+here%3F'
  const response = await read(address, 'application/json')
  const reply = await response.json()
  if (!['answered', 'partial', 'unanswered'].includes(reply.status))
    throw Error('Unexpected answer format. Check whether the website already uses that address.')
  if (
    reply.status === 'unanswered' ||
    !reply.answer ||
    !reply.results?.some((item) => item.source?.quote && item.url)
  ) {
    throw Error(
      'The site received the question but has no sourced answer yet. Check the indexed pages in the Console, then retry.',
    )
  }
  const readable = await read(address + '&format=md', 'text/html', true)
  if (
    !/^(?:text\/plain|text\/markdown)\b/.test(readable.headers.get('content-type') ?? '') ||
    !(await readable.text()).includes(reply.results[0].url)
  ) {
    throw Error(
      'The readable answer does not include the same source. Check whether a cache is rewriting responses.',
    )
  }
  const url = address + '&format=html'
  const page = await read(url, 'text/html')
  const html = await page.text()
  if (
    !page.headers.get('content-type')?.startsWith('text/html') ||
    !page.headers.get('cache-control')?.includes('no-store') ||
    page.headers.get('referrer-policy') !== 'no-referrer' ||
    !html.includes('<form method="get"') ||
    !html.includes('name="q"') ||
    !html.includes('value="What can I do here?"') ||
    !html.includes('<article><h1>')
  ) {
    throw Error(
      'The browser did not get an editable answer page with caching disabled. Check the Worker version and any cache or HTML rewriting on this path.',
    )
  }
  if (config.vars.REBILDER_MCP === 'true') {
    const call = async (id, method, params) => {
      const response = await fetch(base + '/mcp', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
        throw Error('Check that /mcp is free and REBILDER_MCP is true on the connected Worker.')
      }
      const rpc = await response.json()
      if (rpc.id !== id || !rpc.result || rpc.result.isError || rpc.error)
        throw Error(`The MCP server could not complete ${method}.`)
      return rpc.result
    }
    const list = await call(1, 'tools/list', {})
    if (!list.tools?.some((tool) => tool.name === 'ask_business'))
      throw Error('The MCP server did not offer ask_business.')
    const result = await call(2, 'tools/call', {
      name: 'ask_business',
      arguments: { query: 'What can I do here?' },
    })
    let data
    try {
      data = JSON.parse(result.content?.find((part) => part.type === 'text')?.text)
    } catch {
      throw Error('The MCP server did not return a readable answer.')
    }
    if (
      !['answered', 'partial'].includes(data?.status) ||
      !data.answer ||
      !data.results?.some((item) => item.url && reply.results.some((source) => source.url === item.url))
    ) {
      throw Error('Ask and MCP did not return a common source. Check the connected site and key.')
    }
    console.log('MCP offers ask_business and returned an answer with a source shared by Ask.')
  }
  console.log(`The site returned a sourced reply (${reply.status}). Open ${base}${url}`)
  console.log(`To compare the text a chat can read, open ${base}${address}&format=md`)
  if (homepageIssue)
    throw Error(`Questions work. Link to ${base}${path} from your site while you fix the home page.`)
}
await check().catch((error) => {
  console.error(
    error instanceof SyntaxError ? 'Check that the question address returns JSON.' : error.message,
  )
  process.exitCode = 1
})
