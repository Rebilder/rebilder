/** Generate one local config. No network requests or secret prompts. */
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const { values, positionals } = parseArgs({
  options: {
    'keep-ask': { type: 'boolean' },
    mcp: { type: 'boolean' },
    'report-visits': { type: 'string' },
  },
  allowPositionals: true,
})
const [input] = positionals
const domain = input
  ?.trim()
  .toLowerCase()
  .replace(/^https:\/\//, '')
  .replace(/\/$/, '')
if (
  positionals.length !== 1 ||
  !domain ||
  domain.length > 253 ||
  !/\.[a-z]{2,63}$/.test(domain) ||
  domain
    .split('.')
    .some(
      (part) => !/^[a-z0-9-]{1,63}$/.test(part) || part.startsWith('-') || part.endsWith('-'),
    ) ||
  domain.endsWith('.workers.dev')
) {
  console.error('Enter one public hostname, for example npm run setup -- www.example.com')
  process.exit(1)
}
const store = values['report-visits']
if (store !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(store)) {
  console.error(
    'Use your site ID from the Console to report visits. Never pass a key to this command.',
  )
  process.exit(1)
}
const config = new URL('./rebilder-site.json', import.meta.url)
if (existsSync(config)) {
  console.error(
    'A config already exists. Edit rebilder-site.json or start in a fresh copy for another site.',
  )
  process.exit(1)
}
const id = createHash('sha256').update(domain).digest('hex').slice(0, 8)
const name = 'rebilder-' + domain.replaceAll('.', '-').slice(0, 34) + '-' + id
const path = values['keep-ask'] ? '/ask-this-site' : '/ask'
const settings = {
  name,
  main: 'src/index.ts',
  compatibility_date: '2026-08-01',
  workers_dev: false,
  preview_urls: false,
  route: domain + '/*',
  vars: {
    REBILDER_DOMAIN: domain,
    REBILDER_ASK_PATH: path,
    REBILDER_MCP: values.mcp ? 'true' : 'false',
    REBILDER_REPORT_VISITS: store ? 'true' : 'false',
    ...(store && { REBILDER_STORE_ID: store }),
  },
}
writeFileSync(config, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx' })
console.log(
  `Created rebilder-site.json for ${settings.route}. No changes have been made to the site.`,
)
console.log(
  `Check that another Worker does not own this route and ${path} is free before deploying.`,
)
if (values.mcp) console.log('Check that /mcp is free before enabling the public MCP server.')
console.log('Run npm run preview to inspect the build. Then run npm run publish:site.')
console.log(
  'Run npm run connect to set the Worker secret and npm run check:site to test the live answer.',
)
