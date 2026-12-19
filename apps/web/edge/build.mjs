import { copyFile, cp, mkdir, rm, writeFile } from 'node:fs/promises'

const base = {
  compatibility_date: '2026-12-01',
  compatibility_flags: ['nodejs_compat'],
  workers_dev: false,
  preview_urls: false,
  // The webhook verification token travels in a query string. Keep only application logs.
  observability: { enabled: true, logs: { invocation_logs: false } },
  ...(process.env.HYPERDRIVE_ID ? { hyperdrive: [{ binding: 'DB', id: process.env.HYPERDRIVE_ID }] } : {}),
}
await rm('.edge/assets', { recursive: true, force: true })
await mkdir('.edge/assets/_next', { recursive: true })
await cp('.next/static', '.edge/assets/_next/static', { recursive: true })
await copyFile('.next/server/app/index.html', '.edge/assets/index.html')
const jobs = { ...base, name: 'bloatato-jobs', main: '../edge/jobs.ts', triggers: { crons: ['*/15 * * * *'] } }
const host = process.env.STUDIO_HOST?.toLowerCase()
if (host && !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(host))
  throw new Error('STUDIO_HOST must be a hostname without a path or scheme.')
const web = {
  ...base,
  name: 'bloatato-web',
  main: '../edge/web.ts',
  ...(host ? { vars: { STUDIO_HOST: host }, routes: [{ pattern: host, custom_domain: true }] } : {}),
  services: [{ binding: 'JOBS', service: jobs.name }],
  assets: { directory: 'assets', run_worker_first: ['/api/*'] },
}
for (const config of [jobs, web]) await writeFile(`.edge/${config.name}.json`, JSON.stringify(config, null, 2))
