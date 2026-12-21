import { spawnSync } from 'node:child_process'
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expect, test } from 'vitest'

const cwd = resolve(import.meta.dirname, '../../..')

function lint(workspace: string, lines: string[]) {
  const dir = mkdtempSync(join(cwd, workspace, 'boundary-'))
  try {
    const file = join(dir, 'probe.ts')
    writeFileSync(file, lines.join('\n'))
    const result = spawnSync('node_modules/.bin/biome', ['lint', file, '--reporter=json'], { cwd, encoding: 'utf8' })
    const { diagnostics } = JSON.parse(result.stdout)
    const errors = []
    for (const diagnostic of diagnostics) {
      if (diagnostic.severity === 'error') errors.push(diagnostic.location.start.line)
    }
    expect(result.status).toBe(Number(errors.length > 0))
    return errors.sort((a, b) => a - b)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test.each(globSync('{apps,packages}/*/package.json', { cwd }))('%s declares only allowed imports', (file) => {
  const { dependencies, devDependencies, peerDependencies, optionalDependencies } = JSON.parse(
    readFileSync(join(cwd, file), 'utf8'),
  )
  // The infrastructure package runs both CLIs during deployment.
  if (file === 'packages/infra/package.json') {
    delete devDependencies?.cf
    delete devDependencies?.wrangler
  }
  const names = Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies, ...optionalDependencies })
  const imports = names.map((name) => `import ${JSON.stringify(name)}`)
  expect(lint(dirname(file), imports).map((line) => names[line - 1])).toEqual([])
})

test('runtime ternaries are forbidden but conditional types and optional access are allowed', () => {
  expect(
    lint('packages/domain', [
      'use(enabled ? active : inactive)',
      'export type Value<T> = T extends string ? string : number',
      'use(profile?.name ?? fallback)',
    ]),
  ).toEqual([1])
})

test('database, network and workspace restrictions apply together', () => {
  expect(
    lint('packages/domain', [
      "import 'pg'",
      "db.selectFrom('tenants')",
      "client.query('select 1')",
      'sql`select 1`',
      "import '@bloatato/database/runtime'",
      "export * from '@bloatato/worker/jobs'",
      "import('react/jsx-runtime')",
      "require('node:https')",
      'fetch(url)',
      "import '../../testing/src/pricing.ts'",
      "import '@bloatato/contracts'",
      "c.req.query('search')",
    ]),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(
    lint('packages/database', [
      "db.selectFrom('tenants')",
      'client.lookupDelivery(event)',
      'globalThis.fetch(url)',
      "import 'react-dom/server'",
      'const request = fetch',
      'request(url)',
      "globalThis['fetch'](url)",
      "import {instagramGraph as makeClient} from '@bloatato/instagram'",
      'makeClient(account, token, request)',
    ]),
  ).toEqual([2, 3, 4, 5, 7, 8])
  expect(lint('apps/console', ["import 'react'", "fetch('/api/console')", "import '@bloatato/api/edge'"])).toEqual([])
})

test('only integration packages make outbound requests', () => {
  const direct = [
    "fetch('https://example.com')",
    'globalThis.fetch(url)',
    "window['fetch'](url)",
    'new WebSocket(url)',
    'navigator.sendBeacon(url)',
    "import 'axios'",
    "require('node:http')",
    "import('undici')",
    'const {fetch: request} = globalThis',
    'request(url)',
  ]
  expect(lint('apps/worker', direct)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  expect(lint('packages/instagram', direct)).toEqual([])
  expect(lint('apps/console', ["fetch('/api/console')", 'fetch(url)', "fetch('//example.com')"])).toEqual([2, 3])
})

test('Cloudflare bindings, deployment and environment reads stay at entry points', () => {
  expect(
    lint('apps/api', [
      'ctx.waitUntil(work)',
      'use(env.JOBS)',
      "use(env['API'])",
      'export default { async scheduled() {} }',
      "import 'cloudflare:workers'",
      "import 'wrangler/experimental-config'",
      "require('cf/config')",
      "import('cloudflare')",
      "request('https://api.cloudflare.com/client/v4/accounts')",
      'use(process.env.SECRET)',
      "use(process['env'])",
      'use(import.meta.env)',
      "import {env} from 'node:process'",
      'const {env: settings} = process',
      "execSync('pnpm exec wrangler deploy')",
      "spawn('cf', ['deploy'])",
      'const p = process',
      'use(p.env)',
      'use(settings)',
      'use(c.env.settings)',
    ]),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17])
})

test('Neon, Hyperdrive connections and raw PGMQ access stay in database', () => {
  const direct = [
    "import '@neondatabase/serverless'",
    "import('pgmq')",
    "require('pg-pool')",
    ...readFileSync(new URL('./fixtures/queue.txt', import.meta.url), 'utf8')
      .trim()
      .split('\n'),
    'use(env.DB)',
    'use(binding.connectionString)',
    "connect('postgresql://localhost/example')",
    "connect('https://ep-demo.neon.tech/sql')",
    "import '@bloatato/database/queue'",
  ]
  expect(lint('apps/worker', direct)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(lint('packages/database', direct)).toEqual([])
})

test('only the Instagram package can address Graph directly', () => {
  const direct = [
    "request('https://graph.instagram.com/me')",
    `request(\`https://graph.facebook.com/v27.0/\${account}/messages\`)`,
    "request(new URL('https://api.instagram.com/oauth/access_token'))",
    "https.get({ hostname: 'graph.instagram.com' })",
    "import 'instagram-private-api'",
    "import('facebook-nodejs-business-sdk')",
    "require('instagram-graph-api')",
    "request('https://www.instagram.com/api/v1/accounts/')",
  ]
  expect(
    lint('apps/worker', [
      ...direct,
      "import {instagramGraph} from '@bloatato/instagram'",
      'instagramGraph(account, token).sendMessage(id, text)',
      "request('/api/instagram')",
      "open('https://www.instagram.com/shop/')",
    ]),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(lint('packages/instagram', direct)).toEqual([])
})

test('aliases stay local while original names and shared models remain exportable', () => {
  expect(
    lint('apps/api', [
      "export {foo as bar} from 'pkg'",
      "export * as api from 'pkg'",
      "export type {Model as Other} from 'pkg'",
      'export const copy = original',
      'export type Copy = Model',
      "import {user as localUser} from 'pkg'",
      'export {localUser}',
      'export {original as renamed}',
      "import {run as execute} from 'pkg'",
      'execute()',
      'export type Model = { id: string }',
      'export function original() {}',
      "export {foo} from 'pkg'",
      'const local = original',
      'export {local}',
      'type Local = Model',
      'export type {Local}',
      'export default localUser',
      'export type Database = Kysely<Tables>',
      "import {same} from 'pkg'",
      'export {same}',
      'export const {read: load} = api',
      'const {write: save} = api',
      'export {save}',
      "export const get = api['get']",
      'const unused = original',
      'export const {unchanged} = api',
    ]),
  ).toEqual([1, 2, 3, 4, 5, 7, 8, 15, 17, 18, 22, 24, 25, 26])
})
