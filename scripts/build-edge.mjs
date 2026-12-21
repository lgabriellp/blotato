import { copyFile, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const app = process.argv[2]
const names = { console: 'bloatato-web', api: 'bloatato-api', worker: 'bloatato-jobs' }
if (!Object.hasOwn(names, app)) throw new Error('Usage: node scripts/build-edge.mjs console|api|worker')
process.chdir(fileURLToPath(new URL(`../apps/${app}/`, import.meta.url)))

const host = process.env.CONSOLE_HOST?.toLowerCase()
if (host && (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(host) || /(^|\.)workers\.dev$/.test(host)))
  throw new Error('CONSOLE_HOST must be a custom hostname without a path or scheme.')
const smokeHash = process.env.SMOKE_TOKEN_HASH
if (smokeHash && !/^[a-f0-9]{64}$/.test(smokeHash)) throw new Error('Invalid SMOKE_TOKEN_HASH.')
function database(role, binding = 'DB') {
  const id = process.env[`${role}_HYPERDRIVE_ID`]
  return id ? `${binding}: bindings.hyperdrive({ id: ${JSON.stringify(id)} }),` : ''
}
const options = {
  console: `assets: { runWorkerFirst: ['/api/*'] },
    ${host ? `domains: [${JSON.stringify(host)}],` : ''}
    env: { API: bindings.worker({ worker: '${names.api}' }) },`,
  api: `env: {
      ${host ? `CONSOLE_HOST: bindings.text(${JSON.stringify(host)}),` : ''}
      ${smokeHash ? `SMOKE_TOKEN_HASH: bindings.text(${JSON.stringify(smokeHash)}),` : ''}
      ${database('API')}
      ${database('CONSOLE', 'CONSOLE_DB')}
      JOBS: bindings.worker({ worker: '${names.worker}' }),
    },`,
  worker: `triggers: [triggers.scheduled({ schedule: '*/15 * * * *' })],
    env: { ${database('WORKER')} },`,
}

// cf resolves its build tooling from the generated project's package.json.
const { devDependencies } = JSON.parse(await readFile('package.json', 'utf8'))
const { cf, wrangler } = devDependencies
const pkg = { name: names[app], private: true, type: 'module', devDependencies: { cf, wrangler } }
await rm('.edge', { recursive: true, force: true })
await mkdir('.edge')
await writeFile('.edge/package.json', JSON.stringify(pkg, null, 2))
await symlink('../node_modules', '.edge/node_modules', 'dir')
await writeFile(
  '.edge/cloudflare.config.ts',
  `import { bindings, defineConfig${app === 'worker' ? ', triggers' : ''} } from 'cf/config'

export default defineConfig({
  worker: {
    name: '${names[app]}',
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: '${app === 'console' ? '../edge.ts' : '../src/edge.ts'}',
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
  await writeFile(
    '.edge/wrangler.config.ts',
    `import { defineWranglerConfig } from 'wrangler/experimental-config'

export default defineWranglerConfig({ assetsDirectory: './assets' })
`,
  )
}
