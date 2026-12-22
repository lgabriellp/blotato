import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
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
  for (const file of readdirSync(join(work, 'src'))) {
    if (!/^\d+_.*\.ts$/.test(file)) continue
    const released = readFileSync(join(work, 'src', file))
    if (!released.equals(readFileSync(join(import.meta.dirname, '../src', file)))) {
      throw new Error(`Keep ${file} unchanged and add the next numbered migration.`)
    }
  }
  const alias: Record<string, string> = { '#base-migration': join(work, 'src/fixtures.ts') }
  const suite = await startVitest(
    'test',
    ['test/migration.test.ts'],
    { run: true, watch: false, silent: 'passed-only', testTimeout: 30000 },
    { resolve: { alias } },
  )
  await suite.close()
} finally {
  rmSync(work, { recursive: true, force: true })
}
