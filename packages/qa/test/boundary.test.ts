import { globSync, readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { cwd, TestEnv } from './boundary.test-env.ts'

const networkCalls = [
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

const databaseCalls = [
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

const graphRequests = [
  "request('https://graph.instagram.com/me')",
  `request(\`https://graph.facebook.com/v27.0/\${account}/messages\`)`,
  "request(new URL('https://api.instagram.com/oauth/access_token'))",
  "https.get({ hostname: 'graph.instagram.com' })",
  "import 'instagram-private-api'",
  "import 'facebook-nodejs-business-sdk'",
  "import 'instagram-graph-api'",
  "request('https://www.instagram.com/api/v1/accounts/')",
]

test.each(globSync('{apps,packages}/*/package.json', { cwd }))('%s declares only allowed imports', (file) => {
  const env = new TestEnv()
  env.checkManifest({ file })

  expect(env.getForbiddenImports()).toEqual([])
})

test('components stay at module scope and handle their own visibility', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/console',
    lines: [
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
    filename: 'probe.tsx',
  })

  expect(env.getErrorLines({ workspace: 'apps/console' })).toEqual([3, 6, 7, 8, 9, 10, 11, 12, 14])
})

test('JSX guards cannot hide markup or chain boolean checks in props and children', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/console',
    lines: [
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
    filename: 'probe.tsx',
  })

  expect(env.getErrorLines({ workspace: 'apps/console' })).toEqual([3, 6, 7, 8, 9, 10, 11, 12, 13, 14])
})

test('moving a JSX condition into an assignment or return still requires a visibility prop', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/console',
    lines: [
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
    filename: 'probe.tsx',
  })

  expect(env.getErrorLines({ workspace: 'apps/console' })).toEqual([2, 4, 5, 6])
})

test('only static imports are allowed, including inside integration packages', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'packages/instagram',
    lines: [
      "import 'node:path'",
      "import('node:path')",
      'use(() => import(moduleName))',
      "require('node:path')",
      "export type Path = typeof import('node:path')",
    ],
  })

  expect(env.getErrorLines({ workspace: 'packages/instagram' })).toEqual([2, 3, 4])
})

test('use const for fixed values and object properties for dispatch', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'packages/domain',
    lines: [
      'let fixed = 1',
      'use(fixed)',
      'let count = 0',
      'count++',
      'switch (count) { case 1: use(count); break; }',
      "const labels = { one: 'One' }",
      'use(labels.one)',
    ],
  })

  expect(env.getErrorLines({ workspace: 'packages/domain' })).toEqual([1, 5])
})

test('runtime ternaries are forbidden but conditional types and optional access are allowed', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'packages/domain',
    lines: [
      'use(enabled ? active : inactive)',
      'export type Value<T> = T extends string ? string : number',
      'use(profile?.name ?? fallback)',
      'function label(enabled: boolean) { if (enabled) return "On"; return "Off" }',
      'const title = label(true)',
      'use(title)',
    ],
  })

  expect(env.getErrorLines({ workspace: 'packages/domain' })).toEqual([1])
})

test.each(['apps/api/src', 'apps/worker/src'])('%s requires one explicit HTTP method per route', (workspace) => {
  const env = new TestEnv()
  env.lint({
    workspace,
    lines: [
      "api.all('/health', handler)",
      "router['all'](path, handler)",
      "api.on('ALL', ['/console', '/sandbox'], guard)",
      "api.on(['GET', 'all'], path, handler)",
      "api['on']('*', path, handler)",
      'api.on(method, path, handler)',
      "api.on(['GET', method], path, handler)",
      "api.use('/console', guard)",
      "api.get('/health', handler)",
      'api.post(path, handler)',
      "api.on(['GET', 'POST'], '/instagram', handler)",
      "api.on('GET', path, () => list('ALL'))",
      'Promise.all(tasks)',
      "stream.on('data', receive)",
    ],
  })

  expect(env.getErrorLines({ workspace })).toEqual([1, 2, 3, 4, 5, 6, 7, 11])
})

test('API handlers and helpers leave HTTP method checks to middleware', () => {
  const env = new TestEnv()
  const workspace = 'apps/api/src'
  env.lint({
    workspace,
    lines: [
      "export function webhook(request) { if (request.method === 'GET') return challenge(); return receive() }",
      "api.get(path, c => c.req.method === 'GET' && challenge())",
      "api.post(path, c => handlers[c.req.raw['method']](c))",
      'export function dispatch(req) { const { method } = req; return handlers[method]() }',
      'api.get(path, c => { if (methods.includes(c.req.method)) return challenge() })',
      "export function handle(r: Request) { if (r.method === 'GET') return challenge() }",
      "api.use(path, (c, next) => { if (c.req.method !== 'POST') return denied(); return next() })",
      "const guard: MiddlewareHandler = (c, next) => { if (c.req.method === 'GET') return next() }",
      'api.use(path, guard)',
      'api.get(path, c => log(c.req.method))',
      "api.post(path, c => pay(c.req, payment.method === 'card'))",
    ],
  })

  expect(env.getErrorLines({ workspace })).toEqual([1, 2, 3, 4, 5, 6])
})

test.each(['apps/api', 'apps/worker'])('%s parses shared schemas without building new ones', (app) => {
  const env = new TestEnv()
  env.lint({ workspace: app, lines: ["import 'zod'", "import 'zod/v4'", "import 'zod/mini'"] })
  env.lint({
    workspace: `${app}/src`,
    lines: [
      "import { z as schema } from 'zod'",
      "import { sandboxMessage, entityId as id } from '@bloatato/contracts'",
      "api.get('/', c => schema.uuid().safeParse(c.req.param('id')))",
      "api.get('/', c => sandboxMessage.pick({ tenant_id: true }).safeParse(c.req.query()))",
      "api.get('/', c => id.optional().parse(c.req.param('id')))",
      "api.get('/', c => id.safeParse(c.req.param('id')))",
      "api.post('/', async c => sandboxMessage.parse(await c.req.json()))",
      'other.pick({})',
      'JSON.parse(raw)',
      "import * as contracts from '@bloatato/contracts'",
      "api.post('/', c => contracts.sandboxMessage.extend({}).parse(c.req.query()))",
    ],
  })

  expect(env.getErrorLines({ workspace: app })).toEqual([1, 2, 3])
  expect(env.getErrorLines({ workspace: `${app}/src` })).toEqual([1, 4, 5, 11])
})

test('contracts can declare and compose Zod schemas', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'packages/contracts/src',
    lines: [
      "import { z } from 'zod'",
      'const query = z.object({ id: z.uuid() })',
      'export const filter = query.partial()',
    ],
  })

  expect(env.getErrorLines({ workspace: 'packages/contracts/src' })).toEqual([])
})

test.each(['apps/api/src', 'packages/domain/src'])('%s lets errors propagate', (workspace) => {
  const env = new TestEnv()
  env.lint({
    workspace,
    lines: [
      'try { act() } catch (error) { report(error) }',
      'work().catch(report)',
      "work()['catch'](report)",
      'await work()',
    ],
  })

  expect(env.getErrorLines({ workspace })).toEqual([1, 2, 3])
})

test('routes delegate cleanup and use Hono for errors', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/api/src',
    lines: [
      "api.get('/', async c => { try { return await run(c) } finally { cleanup() } })",
      'work().finally(cleanup)',
      'resource.close()',
      'db.destroy()',
      'api.onError(handleError)',
      "api.post('/', c => c.env.withConsole(save))",
    ],
  })

  expect(env.getErrorLines({ workspace: 'apps/api/src' })).toEqual([1, 2, 3, 4])
})

test('backend catches must handle failures and preserve translated causes', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/worker/src',
    lines: [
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
    ],
  })

  expect(env.getErrorLines({ workspace: 'apps/worker/src' })).toEqual([1, 2, 3, 4, 5, 7, 8])
})

test('repository executions stay outside iteration and atomic callbacks', () => {
  const env = new TestEnv()
  const workspace = 'packages/database/src'
  env.lint({
    workspace,
    lines: [
      'for (const item of items) await select(item).execute()',
      'for (const key in items) await select(key).executeTakeFirst()',
      'for (let i = 0; i < items.length; i++) await query.executeTakeFirstOrThrow()',
      'while (more) await db.executeQuery(query)',
      "do { await q['execute']() } while (more)",
      'await Promise.all(items.map(item => select(item).execute()))',
      'items.forEach(item => { select(item).execute() })',
      'items.reduce((_a, item) => select(item).execute(), start)',
      'atomic(db, async trx => trx.selectFrom(table).execute())',
      'repo.atomic(db, async trx => sqlQuery.execute(trx))',
      'export function profiles(db, ids) { return db.selectFrom(table).where(key, op, ids.map(toId)).execute() }',
      'atomic(db, async trx => profiles(db, ids, trx))',
      'for (const row of await query.execute()) use(row)',
      'use((await query.execute()).map(toId))',
      "items['flatMap'](item => select(item).execute())",
    ],
  })

  expect(env.getErrorLines({ workspace })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15])
})

test('only database owners open connections and start transactions', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'packages/admin/src',
    lines: [
      "import '@bloatato/database/postgres'",
      "import { openConsole as open } from '@bloatato/database/local'",
      'open()',
      'db.destroy()',
      "pool['end']()",
      'new PGlite()',
      'withLocalDatabase(url, dir, run)',
      "import { database as raw } from '@bloatato/database/local'",
      'raw()',
    ],
  })
  env.lint({
    workspace: 'packages/database/src',
    lines: [
      'db.transaction().execute(work)',
      "db['startTransaction']()",
      'trx.commit()',
      'trx.rollback()',
      'atomic(db, work)',
      "query('BEGIN')",
      "query('rollback;')",
      'startTransaction(db)',
      'commit(db, change)',
    ],
  })

  expect(env.getErrorLines({ workspace: 'packages/admin/src' })).toEqual([1, 2, 4, 5, 6, 8])
  expect(env.getErrorLines({ workspace: 'packages/database/src' })).toEqual([1, 2, 3, 4, 6, 7, 8])
})

test('backend timers stay in the recovery scheduler', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/worker/src',
    lines: [
      'setInterval(work, 100)',
      'globalThis.setTimeout(work, 100)',
      "globalThis['setInterval'](work, 100)",
      "import { setInterval as repeat } from 'node:timers'",
      'repeat(work, 100)',
      'AbortSignal.timeout(100)',
    ],
  })

  expect(env.getErrorLines({ workspace: 'apps/worker/src' })).toEqual([1, 2, 3, 4])
})

test('database, network and workspace restrictions apply together', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'packages/domain',
    lines: [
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
    ],
  })
  env.lint({
    workspace: 'packages/database',
    lines: [
      "db.selectFrom('tenants')",
      'client.lookupDelivery(event)',
      'globalThis.fetch(url)',
      "import 'react-dom/server'",
      'const request = fetch',
      'request(url)',
      "globalThis['fetch'](url)",
      "import {instagramGraph as makeClient} from '@bloatato/instagram'",
      'makeClient(account, token, request)',
    ],
  })
  env.lint({
    workspace: 'apps/console',
    lines: ["import 'react'", "fetch('/api/console')", "import '@bloatato/api/edge'"],
  })

  expect(env.getErrorLines({ workspace: 'packages/domain' })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(env.getErrorLines({ workspace: 'packages/database' })).toEqual([2, 3, 4, 5, 7, 8])
  expect(env.getErrorLines({ workspace: 'apps/console' })).toEqual([])
})
test('only integration packages make outbound requests', () => {
  const env = new TestEnv()
  env.lint({ workspace: 'apps/worker', lines: networkCalls })
  env.lint({ workspace: 'packages/instagram', lines: networkCalls })
  env.lint({ workspace: 'apps/console', lines: ["fetch('/api/console')", 'fetch(url)', "fetch('//example.com')"] })

  expect(env.getErrorLines({ workspace: 'apps/worker' })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  expect(env.getErrorLines({ workspace: 'packages/instagram' })).toEqual([])
  expect(env.getErrorLines({ workspace: 'apps/console' })).toEqual([2, 3])
})

test('Cloudflare bindings, deployment and environment reads stay at entry points', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/api',
    lines: [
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
    ],
  })

  expect(env.getErrorLines({ workspace: 'apps/api' })).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  ])
})
test('Neon, Hyperdrive connections and raw PGMQ access stay in database', () => {
  const env = new TestEnv()
  env.lint({ workspace: 'apps/worker', lines: databaseCalls })
  env.lint({ workspace: 'packages/database', lines: databaseCalls })

  expect(env.getErrorLines({ workspace: 'apps/worker' })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(env.getErrorLines({ workspace: 'packages/database' })).toEqual([])
})
test('only the Instagram package can address Graph directly', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/worker',
    lines: [
      ...graphRequests,
      "import {instagramGraph} from '@bloatato/instagram'",
      'instagramGraph(account, token).sendMessage(id, text)',
      "request('/api/instagram')",
      "open('https://www.instagram.com/shop/')",
    ],
  })
  env.lint({ workspace: 'packages/instagram', lines: graphRequests })

  expect(env.getErrorLines({ workspace: 'apps/worker' })).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(env.getErrorLines({ workspace: 'packages/instagram' })).toEqual([])
})

test('aliases stay local while original names and shared models remain exportable', () => {
  const env = new TestEnv()
  env.lint({
    workspace: 'apps/api',
    lines: [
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
    ],
  })

  expect(env.getErrorLines({ workspace: 'apps/api' })).toEqual([1, 2, 3, 4, 5, 7, 8, 15, 17, 18, 22, 24, 25, 26])
})

test('test callbacks create their own environment and use named DM or comment actions and shared generators', () => {
  const env = new TestEnv()
  const workspace = 'packages/qa'
  env.lint({
    workspace,
    filename: 'probe.test.ts',
    lines: [
      "test('valid', () => { const env = new TestEnv(); env.sendDm(); expect(env.getStatus()).toBe(200) })",
      "it('inline', () => run())",
      "test.skip('missing', async () => { await run() })",
      "test.each(rows)('late', () => { initialize(); const env = new TestEnv(); env.sendDm() })",
      'env.sendReply()',
      'crypto.randomUUID()',
      'Math.random()',
      'random.eventId()',
    ],
  })
  expect(env.getErrorLines({ workspace })).toEqual([2, 3, 4, 5, 6, 7])
})

test('Vitest cases run sequentially while a scenario may exercise competing operations', () => {
  const env = new TestEnv()
  const workspace = 'packages/qa'
  env.lint({
    workspace,
    filename: 'probe.test.ts',
    lines: [
      "test.concurrent('first', () => { const env = new TestEnv(); env.sendDm() })",
      "it.concurrent.each(rows)('second', () => { const env = new TestEnv(); env.sendDm() })",
      "describe.concurrent('group', () => {})",
      "suite['concurrent']('group', () => {})",
      "test('race', async () => { const env = new TestEnv(); await env.processInbox({ workers: 2 }) })",
      "test.each(rows)('ordinary', () => { const env = new TestEnv(); env.sendDm() })",
    ],
  })
  expect(env.getErrorLines({ workspace })).toEqual([1, 2, 3, 4])
})

test('environment files reject assertions, vague names and direct randomness', () => {
  const env = new TestEnv()
  const workspace = 'packages/qa'
  env.lint({
    workspace,
    filename: 'probe.test-env.tsx',
    lines: [
      'export class TestEnv {',
      'sendComment() { return random.eventId() }',
      'sendReply() { return 1 }',
      'getStatus = () => expect(value)',
      'sendDm() { return crypto.randomUUID() }',
      '}',
    ],
  })
  expect(env.getErrorLines({ workspace })).toEqual([3, 4, 5])
})
