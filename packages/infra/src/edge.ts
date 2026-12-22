import { execFileSync } from 'node:child_process'
import { copyFile, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const [action, app] = process.argv.slice(2)
// These deployed Worker IDs own the existing secrets and service bindings.
const names = { console: 'bloatato-web', api: 'bloatato-api', worker: 'bloatato-jobs' }
if (
  (action !== 'build' && action !== 'check' && action !== 'deploy') ||
  (app !== 'console' && app !== 'api' && app !== 'worker')
)
  throw new Error('Usage: node src/edge.ts build|check|deploy console|api|worker')
process.chdir(resolve(import.meta.dirname, '../../../apps', app))

const host = process.env.CONSOLE_HOST?.toLowerCase()
if (host && (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(host) || /(^|\.)workers\.dev$/.test(host)))
  throw new Error('CONSOLE_HOST must be a custom hostname without a path or scheme.')
const smokeHash = process.env.SMOKE_TOKEN_HASH
if (smokeHash && !/^[a-f0-9]{64}$/.test(smokeHash)) throw new Error('Invalid SMOKE_TOKEN_HASH.')
function database(role: 'API' | 'CONSOLE' | 'WORKER', binding = 'DB') {
  const id = process.env[`${role}_HYPERDRIVE_ID`]
  if (id) return `${binding}: bindings.hyperdrive({ id: ${JSON.stringify(id)} }),`
  return ''
}

function textBinding(name: string, value: string | undefined) {
  if (value) return `${name}: bindings.text(${JSON.stringify(value)}),`
  return ''
}

const domains = []
if (host) domains.push(host)
const options = {
  console: `assets: { runWorkerFirst: ['/api/*'] },
    domains: ${JSON.stringify(domains)},
    env: {
      API: bindings.worker({ worker: '${names.api}' }),
      USAGE: bindings.analyticsEngineDataset({ name: 'blotato_usage' }),
    },`,
  api: `env: {
      ${textBinding('CONSOLE_HOST', host)}
      ${textBinding('SMOKE_TOKEN_HASH', smokeHash)}
      ${database('API')}
      ${database('CONSOLE', 'CONSOLE_DB')}
      JOBS: bindings.worker({ worker: '${names.worker}' }),
    },`,
  worker: `triggers: [triggers.scheduled({ schedule: '*/15 * * * *' })],
    env: { ${database('WORKER')} },`,
}

// cf resolves its build tooling from the generated project's package.json.
const { devDependencies } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const { cf, wrangler } = devDependencies
const pkg = { name: names[app], private: true, type: 'module', devDependencies: { cf, wrangler } }
if (app === 'console') execFileSync(process.execPath, ['--run', 'build'], { stdio: 'inherit' })
await rm('.edge', { recursive: true, force: true })
await mkdir('.edge')
await writeFile('.edge/package.json', JSON.stringify(pkg, null, 2))
await symlink(resolve(import.meta.dirname, '../node_modules'), '.edge/node_modules', 'dir')
const entrypoint = { console: '../edge.ts', api: '../src/edge.ts', worker: '../src/edge.ts' }[app]
function configImports(app: keyof typeof names) {
  if (app === 'worker') return 'bindings, defineConfig, triggers'
  return 'bindings, defineConfig'
}
await writeFile(
  '.edge/cloudflare.config.ts',
  `import { ${configImports(app)} } from 'cf/config'

export default defineConfig({
  worker: {
    name: '${names[app]}',
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: '${entrypoint}',
    previewUrls: false,
    workersDev: false,
    // Webhook verification tokens travel in query strings. Keep only application logs.
    observability: { enabled: true, logs: { invocationLogs: false } },
    ${options[app]}
  },
})
`,
)

if (app === 'console') {
  await mkdir('.edge/assets/_next', { recursive: true })
  await cp('.next/static', '.edge/assets/_next/static', { recursive: true })
  await copyFile('.next/server/app/index.html', '.edge/assets/index.html')
  await cp('public', '.edge/assets', { recursive: true, dereference: true })
  execFileSync(process.execPath, ['--run', 'build:usage'], { stdio: 'inherit' })
  for (const page of ['presentation', 'full_presentation', 'design-system']) {
    const file = `.edge/assets/${page}.html`
    const html = await readFile(file, 'utf8')
    await writeFile(file, html.replace('</head>', '<script defer src="/usage.js"></script></head>'))
  }
  await writeFile(
    '.edge/wrangler.config.ts',
    `import { defineWranglerConfig } from 'wrangler/experimental-config'

export default defineWranglerConfig({ assetsDirectory: './assets' })
`,
  )
}

const flags = { check: '--dry-run', deploy: '--no-provision' }
if (action !== 'build') {
  execFileSync('cf', ['deploy', flags[action]], {
    cwd: '.edge',
    stdio: 'inherit',
  })
}
