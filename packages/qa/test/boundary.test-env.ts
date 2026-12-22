import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const cwd = resolve(import.meta.dirname, '../../..')

export class TestEnv {
  private readonly errors = new Map<string, number[]>()
  private forbiddenImports: string[] = []
  checkManifest({ file }: { file: string }) {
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
    this.forbiddenImports = lint(dirname(file), imports).map((line) => names[line - 1])
  }
  getForbiddenImports() {
    return this.forbiddenImports
  }
  lint({ workspace, lines, filename }: { workspace: string; lines: string[]; filename?: string }) {
    this.errors.set(workspace, lint(workspace, lines, filename))
  }
  getErrorLines({ workspace }: { workspace: string }) {
    return this.errors.get(workspace)
  }
}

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
    if (result.status !== Number(errors.length > 0)) throw new Error(result.stderr || result.stdout)
    return errors.sort((a, b) => a - b)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export { cwd }
