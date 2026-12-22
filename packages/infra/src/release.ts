import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'

function checkRelease() {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  if (head !== process.env.GITHUB_SHA) throw new Error('main has advanced. Deploy the latest validated commit.')
  const { HAS_DEPLOY_TOKEN, HAS_MIGRATION_URL, CLOUDFLARE_ACCOUNT_ID } = process.env
  if (HAS_DEPLOY_TOKEN !== 'true' || HAS_MIGRATION_URL !== 'true' || !CLOUDFLARE_ACCOUNT_ID)
    throw new Error('Set CLOUDFLARE_API_TOKEN, DATABASE_MIGRATION_URL and CLOUDFLARE_ACCOUNT_ID before migrating.')
}

function smokeToken() {
  const output = process.env.GITHUB_OUTPUT
  if (!output) throw new Error('Missing GITHUB_OUTPUT.')
  const token = randomBytes(32).toString('hex')
  console.log(`::add-mask::${token}`)
  const hash = createHash('sha256').update(token).digest('hex')
  appendFileSync(output, `hash=${hash}\ntoken=${token}\n`)
}

function main(command: string) {
  if (command === 'check') return checkRelease()
  if (command === 'smoke-token') return smokeToken()
  throw new Error('Expected check or smoke-token.')
}

main(process.argv[2])
