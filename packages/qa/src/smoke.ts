import { setTimeout as wait } from 'node:timers/promises'

type SmokeData = {
  status?: string
  tenants?: { test?: boolean; tenant_id?: string }[]
  tenant_id?: string
  pending?: number
}

async function responseData(response: Response, type?: string): Promise<SmokeData | string | null> {
  if (type === 'application/json') return response.json()
  if (type === 'text/html') return response.text()
  return null
}

export async function runSmoke() {
  const host = process.env.CONSOLE_HOST?.toLowerCase()
  const token = process.env.SMOKE_TOKEN
  const tenantId = '9dc68b8c-44e6-4a47-84c1-4fac02345e3a'
  const deadline = AbortSignal.timeout(100_000)

  async function check(
    name: string,
    path: string,
    validate: (data: SmokeData | string | null, status: number) => boolean,
    init: RequestInit = {},
  ) {
    let status: number | undefined
    try {
      while (!deadline.aborted) {
        const response = await fetch(`https://${host}${path}`, {
          ...init,
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.any([deadline, AbortSignal.timeout(15_000)]),
        }).catch((error) => {
          if (error instanceof TypeError || error.name === 'TimeoutError') return null
          throw error
        })
        status = response?.status
        if (response?.ok) {
          const type = response.headers.get('content-type')?.split(';')[0]
          const data = await responseData(response, type)
          if (validate(data, response.status)) {
            console.log(`${name} passed`)
            return
          }
        }
        if (response && !response.ok) {
          await response.body?.cancel()
          if (response.status < 500 && ![401, 403, 404, 429].includes(response.status)) break
        }
        await wait(3000, undefined, { signal: deadline })
      }
    } catch {
      // Never print the response or parse error. It may contain private console data.
      console.error(`${name} could not complete before the deadline or returned an invalid response.`)
    }
    if (status) throw new Error(`${name} failed (HTTP ${status})`)
    throw new Error(`${name} failed (unreachable)`)
  }

  if (!host || !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(host) || /(^|\.)workers\.dev$/.test(host))
    throw new Error('Expected a custom CONSOLE_HOST.')
  if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error('Missing or invalid SMOKE_TOKEN.')

  await check(
    'Console page',
    '/',
    (html, status) =>
      status === 200 && typeof html === 'string' && html.includes('<title>Blotato') && html.includes('/_next/static/'),
  )
  // Cloudflare serves the HTML files at extensionless URLs and redirects .html requests.
  await check(
    'Presentation',
    '/presentation',
    (html, status) =>
      status === 200 &&
      typeof html === 'string' &&
      html.match(/<section\b/g)?.length === 7 &&
      html.includes('href="full_presentation.html"') &&
      html.includes('href="/design-system.html"') &&
      html.includes('href="/#console"'),
  )
  await check(
    'Full presentation',
    '/full_presentation',
    (html, status) =>
      status === 200 &&
      typeof html === 'string' &&
      html.includes('<h2>The inbox and outbox patterns</h2>') &&
      html.includes('href="/design-system.html"') &&
      html.includes('href="/#console"'),
  )
  await check(
    'Design system',
    '/design-system',
    (html, status) =>
      status === 200 &&
      typeof html === 'string' &&
      html.includes('<title>Blotato · Design system</title>') &&
      html.includes('href="/#console"'),
  )
  await check(
    'API health',
    '/api/health',
    (data, status) => status === 200 && typeof data === 'object' && data?.status === 'ok',
  )
  await check(
    'Test tenant',
    '/api/console',
    (data, status) =>
      status === 200 &&
      typeof data === 'object' &&
      Array.isArray(data?.tenants) &&
      data.tenants.some((t) => t?.test === true && t.tenant_id === tenantId),
  )
  await check(
    'Test tenant drain',
    `/api/test-tenants/${tenantId}/drain`,
    (data, status) => {
      if (
        typeof data === 'object' &&
        data?.tenant_id === tenantId &&
        typeof data.pending === 'number' &&
        Number.isSafeInteger(data.pending)
      ) {
        if (status === 200 && data.pending === 0) return true
        if (status === 202 && data.pending > 0) return false
      }
      throw new Error('Unexpected drain result.')
    },
    { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
  )
}

if (import.meta.main) await runSmoke()
