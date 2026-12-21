import { spawnSync } from 'node:child_process'
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expect, test } from 'vitest'

const cwd = resolve(import.meta.dirname, '../../..')

function lint(workspace: string, lines: string[], filename = 'probe.ts') {
  const dir = mkdtempSync(join(cwd, workspace, 'boundary-'))
  try {
    const file = join(dir, filename)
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

test('components stay at module scope and handle their own visibility', () => {
  expect(
    lint(
      'apps/console',
      [
        'function Panel({visible = true}) { if (!visible) return null; return <div><h2>Title</h2></div> }',
        'export function Parent({ready, items}) {',
        '  function Nested() { return <span /> }',
        '  return <>',
        '    <Nested />',
        '    {ready && (<div><h2>Title</h2></div>)}',
        '    {ready && <section><Panel /></section>}',
        '    {ready && <><Panel /><Panel /></>}',
        '    {ready && <Panel />}',
        '    {ready && (<Panel />)}',
        '    {ready && <Panel>Text</Panel>}',
        '    {ready && <ui.Panel />}',
        '    <Panel visible={ready} />',
        '    {ready && <span>Error</span>}',
        '    {items.map(item => <div key={item}><Panel /></div>)}',
        '  </>',
        '}',
      ],
      'probe.tsx',
    ),
  ).toEqual([3, 6, 7, 8, 9, 10, 11, 12, 14])
})

test('JSX guards cannot hide markup or chain boolean checks in props and children', () => {
  expect(
    lint(
      'apps/console',
      [
        'export function Inspector({adding, addingTrigger, first, issue, busy}) {',
        '  return <>',
        '    {!adding && !addingTrigger && first && issue && issue !== missingAction && (',
        '      <div className="wait" role="status">{issue}</div>',
        '    )}',
        '    {busy && <path />}',
        '    {issue || <span>Ready</span>}',
        '    <Panel disabled={busy || adding || addingTrigger} />',
        '    <Panel visible={first && (adding || addingTrigger)} />',
        '    {first && issue && issue.message}',
        '    <Panel visible={(first && issue && !adding)} />',
        '    <Panel disabled={!!((busy || adding || addingTrigger))} />',
        '    <Panel visible={!busy && !(adding || addingTrigger)} />',
        '    {first && issue && issue.items.map(item => <li key={item.id} />)}',
        '    <Panel choosing={adding || addingTrigger} issue={issue} />',
        '    <Panel onClick={() => first && issue && report(issue)} />',
        '    {first && issue.message}',
        '    {issue ?? first ?? "Ready"}',
        '  </>',
        '}',
      ],
      'probe.tsx',
    ),
  ).toEqual([3, 6, 7, 8, 9, 10, 11, 12, 13, 14])
})

test('moving a JSX condition into an assignment or return still requires a visibility prop', () => {
  expect(
    lint(
      'apps/console',
      [
        'export function Content({ready}) {',
        '  const panel = ready && <Panel />',
        '  use(panel)',
        '  if (ready) return <Panel />',
        '  if (!ready) { return (<Panel />) }',
        '  return ready && ((<Panel />))',
        '}',
        'export function Prompt({paths}) {',
        '  if (!paths) return null',
        '  return <RepairPanel paths={paths} />',
        '}',
      ],
      'probe.tsx',
    ),
  ).toEqual([2, 4, 5, 6])
})

test('only static imports are allowed, including inside integration packages', () => {
  expect(
    lint('packages/instagram', [
      "import 'node:path'",
      "import('node:path')",
      'use(() => import(moduleName))',
      "require('node:path')",
      "export type Path = typeof import('node:path')",
    ]),
  ).toEqual([2, 3, 4])
})

test('use const for fixed values and object properties for dispatch', () => {
  expect(
    lint('packages/domain', [
      'let fixed = 1',
      'use(fixed)',
      'let count = 0',
      'count++',
      'switch (count) { case 1: use(count); break; }',
      "const labels = { one: 'One' }",
      'use(labels.one)',
    ]),
  ).toEqual([1, 5])
})

test('runtime ternaries are forbidden but conditional types and optional access are allowed', () => {
  expect(
    lint('packages/domain', [
      'use(enabled ? active : inactive)',
      'export type Value<T> = T extends string ? string : number',
      'use(profile?.name ?? fallback)',
      'function label(enabled: boolean) { if (enabled) return "On"; return "Off" }',
      'const title = label(true)',
      'use(title)',
    ]),
  ).toEqual([1])
})

test.each(['apps/api/src', 'packages/domain/src'])('%s lets errors propagate', (workspace) => {
  expect(
    lint(workspace, [
      'try { act() } catch (error) { report(error) }',
      'work().catch(report)',
      "work()['catch'](report)",
      'await work()',
    ]),
  ).toEqual([1, 2, 3])
})

test('routes delegate cleanup and use Hono for errors', () => {
  expect(
    lint('apps/api/src', [
      "api.get('/', async c => { try { return await run(c) } finally { cleanup() } })",
      'work().finally(cleanup)',
      'resource.close()',
      'db.destroy()',
      'api.onError(handleError)',
      "api.post('/', c => c.env.withConsole(save))",
    ]),
  ).toEqual([1, 2, 3, 4])
})

test('backend catches must handle failures and preserve translated causes', () => {
  expect(
    lint('apps/worker/src', [
      'work().catch(() => null)',
      'work().catch(() => undefined)',
      'work().catch(() => false)',
      'work().catch(() => [])',
      'function read() { try { return load() } catch { return null } }',
      'use(read)',
      'try { work() } catch (error) { throw error }',
      'try { work() } catch { throw new Error("failed") }',
      'try { work() } catch (cause) { throw new Error("failed", { cause }) }',
      'work().catch(report)',
      'try { work() } finally { release() }',
    ]),
  ).toEqual([1, 2, 3, 4, 5, 7, 8])
})

test('only database owners open connections and start transactions', () => {
  expect(
    lint('packages/admin/src', [
      "import '@bloatato/database/postgres'",
      "import { openConsole as open } from '@bloatato/database/local'",
      'open()',
      'db.destroy()',
      "pool['end']()",
      'new PGlite()',
      'withLocalDatabase(url, dir, run)',
      "import { database as raw } from '@bloatato/database/local'",
      'raw()',
    ]),
  ).toEqual([1, 2, 4, 5, 6, 8])
  expect(
    lint('packages/database/src', [
      'db.transaction().execute(work)',
      "db['startTransaction']()",
      'trx.commit()',
      'trx.rollback()',
      'atomic(db, work)',
      "query('BEGIN')",
      "query('rollback;')",
      'startTransaction(db)',
      'commit(db, change)',
    ]),
  ).toEqual([1, 2, 3, 4, 6, 7, 8])
})

test('backend timers stay in the recovery scheduler', () => {
  expect(
    lint('apps/worker/src', [
      'setInterval(work, 100)',
      'globalThis.setTimeout(work, 100)',
      "globalThis['setInterval'](work, 100)",
      "import { setInterval as repeat } from 'node:timers'",
      'repeat(work, 100)',
      'AbortSignal.timeout(100)',
    ]),
  ).toEqual([1, 2, 3, 4])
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
      "import 'react/jsx-runtime'",
      "import 'node:https'",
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
    "import 'node:http'",
    "import 'undici'",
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
      "import 'cf/config'",
      "import 'cloudflare'",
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
    "import 'pgmq'",
    "import 'pg-pool'",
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
    "import 'facebook-nodejs-business-sdk'",
    "import 'instagram-graph-api'",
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
