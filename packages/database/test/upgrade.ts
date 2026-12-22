import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { startVitest } from 'vitest/node'

const ref = process.argv[2]
if (!ref) throw new Error('Pass the base Git revision.')
const base = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
  encoding: 'utf8',
}).trim()
// Keep the extracted sources under the package so they resolve the same installed dependencies.
const work = mkdtempSync(join(import.meta.dirname, '../.upgrade-'))
try {
  const archive = join(work, 'base.tar')
  execFileSync('git', ['archive', '--output', archive, base, 'package.json', 'src', 'vendor'])
  execFileSync('tar', ['-xf', archive, '-C', work])
  const suite = await startVitest(
    'test',
    ['test/migration.test.ts'],
    { run: true, watch: false, silent: 'passed-only', testTimeout: 30000 },
    { resolve: { alias: { '#base-migration': join(work, 'src/migrate.ts') } } },
  )
  await suite.close()
} finally {
  rmSync(work, { recursive: true, force: true })
}
