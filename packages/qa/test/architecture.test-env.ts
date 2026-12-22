import { execFileSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { checkQueries, inlineRequiredRow } from '../src/check-queries.ts'
import { checkTestEnv } from '../src/check-test-env.ts'

const root = resolve(import.meta.dirname, '../../..')
const src = join(root, 'packages/database/src')

type Dependency = { id: string; scope: string; source: string }
type Project = {
  id: string
  source: string
  config: { dependsOn?: (string | Dependency)[] }
  dependencies?: Dependency[]
}
const { projects }: { projects: Project[] } = JSON.parse(
  execFileSync('node_modules/.bin/moon', ['--cache', 'read', 'query', 'projects'], { cwd: root, encoding: 'utf8' }),
)
const manifests = globSync('{apps,packages}/*/package.json', { cwd: root })

export class TestEnv {
  private nonTypeScriptScripts: string[] = []
  inspectScripts() {
    const paths = execFileSync('git', ['ls-files', '-coz', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
    this.nonTypeScriptScripts = paths.split('\0').filter((path) => {
      const file = join(root, path)
      if (/\.(?:[cm]?jsx?|sh|bash|zsh|ps1|py|rb)$/i.test(path)) return existsSync(file)
      if (!/^\.github\/workflows\/.*\.ya?ml$/.test(path) || !existsSync(file)) return false
      return /^\s*(?:- )?run:\s*[|>]/m.test(readFileSync(file, 'utf8'))
    })
  }
  getNonTypeScriptScripts() {
    return this.nonTypeScriptScripts
  }

  private queryErrors: string[] = []
  inspectQueries() {
    const dir = mkdtempSync(join(tmpdir(), 'query-check-'))
    try {
      const folder = join(dir, 'packages/database/src')
      mkdirSync(folder, { recursive: true })
      const file = join(folder, 'lookup.ts')
      writeFileSync(
        file,
        `
        import type { Database } from ${JSON.stringify(join(src, 'database.ts'))}
        declare const db: Database
        declare function lookup(db: Database, id: string): void
        const ids = ['a','b']
        function one() { return db.selectFrom('tenants').executeTakeFirst() }
        function wrapper() { return one() }
        function many() {
          one()
          db.selectFrom('tenants').execute()
          return db.selectFrom('tenants')['executeTakeFirstOrThrow']()
        }
        function required() { return db.selectFrom('tenants').executeTakeFirstOrThrow() }
        async function mixed() { const row = await db.selectFrom('tenants').executeTakeFirstOrThrow(); return row.id }
        for (const id of ids) lookup(db, id)
        ids.map(wrapper)
        ids.forEach(() => wrapper())
        const load = () => db.selectFrom('tenants').execute()
        while (true) { load(); break }
        ids.map(id => id.length)
        atomic(db, async () => db.selectFrom('tenants').execute())
      `,
      )
      this.queryErrors = checkArchitecture([file]).map((error) => error.split(' ')[1])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  getQueryErrors() {
    return this.queryErrors
  }

  private environmentErrors: string[] = []
  inspectEnvironments({ files }: { files: Record<string, string> }) {
    const directory = mkdtempSync(join(tmpdir(), 'environment-'))
    try {
      const paths = Object.entries(files).map(([name, code]) => {
        const file = join(directory, name)
        writeFileSync(file, code)
        return file
      })
      this.environmentErrors = checkArchitecture(paths).flatMap((error) => error.match(/test-env-[a-z]+(?=:)/g) ?? [])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
  getEnvironmentErrors() {
    return this.environmentErrors
  }

  private resolveDependenciesResult!: ReturnType<typeof resolveDependencies>
  resolveDependencies() {
    this.resolveDependenciesResult = resolveDependencies()
  }
  getManifests = () => this.resolveDependenciesResult.manifests
  getMismatches = () => this.resolveDependenciesResult.mismatches

  private checkManifestResult!: ReturnType<typeof checkManifest>
  checkManifest(options: { file: string }) {
    this.checkManifestResult = checkManifest(options)
  }
  getForbiddenRuntime = () => this.checkManifestResult.forbiddenRuntime
  getForbiddenDevelopment = () => this.checkManifestResult.forbiddenDevelopment

  private checkRepositoriesResult!: ReturnType<typeof checkRepositories>
  checkRepositories() {
    this.checkRepositoriesResult = checkRepositories()
  }
  getFiles = () => this.checkRepositoriesResult.files
  getErrors = () => this.checkRepositoriesResult.errors

  private inspectImportsResult!: ReturnType<typeof inspectImports>
  inspectImports() {
    this.inspectImportsResult = inspectImports()
  }
  getImportErrors = () => this.inspectImportsResult.errors
  getProductionError = () => this.inspectImportsResult.productionError
  getTestError = () => this.inspectImportsResult.testError

  private inspectPathsResult!: ReturnType<typeof inspectPaths>
  inspectPaths() {
    this.inspectPathsResult = inspectPaths()
  }
  getPathErrors = () => this.inspectPathsResult.errors

  private inspectTransactionsResult!: ReturnType<typeof inspectTransactions>
  inspectTransactions() {
    this.inspectTransactionsResult = inspectTransactions()
  }
  getViolations = () => this.inspectTransactionsResult.violations
}

function resolveDependencies() {
  const mismatches = []

  const observedManifests = projects.map((p) => join(p.source, 'package.json')).sort()
  const graph = new Map<string, Dependency[]>()
  for (const { id, config, dependencies = [] } of projects) {
    const expected = (config.dependsOn ?? []).map((dep) => {
      if (typeof dep === 'string') return `${dep}:production`
      return `${dep.id}:${dep.scope}`
    })
    const actual = dependencies.map((dep) => `${dep.id}:${dep.scope}`)
    if (JSON.stringify(actual.sort()) !== JSON.stringify(expected.sort())) mismatches.push(id)
    graph.set(id, dependencies)
  }

  const visited = new Set<string>()
  function visit(id: string, path: string[]) {
    if (visited.has(id)) return
    const chain = [...path, id]
    if (path.includes(id)) throw new Error(`Dependency cycle: ${chain.join(' -> ')}`)
    const targets = graph.get(id)
    if (!targets) throw new Error(`Unknown workspace: ${chain.join(' -> ')}`)
    for (const target of targets) visit(target.id, chain)
    visited.add(id)
  }
  for (const id of graph.keys()) visit(id, [])

  return { manifests: observedManifests, mismatches }
}

function checkManifest({ file }: { file: string }) {
  const { dependencies, devDependencies, peerDependencies, optionalDependencies } = JSON.parse(
    readFileSync(join(root, file), 'utf8'),
  )
  const workspace = dirname(file).split(sep).join('/')
  const runtime = Object.keys({ ...dependencies, ...peerDependencies, ...optionalDependencies })
  const forbiddenRuntime = runtime.filter((name) => !allowed(workspace, name, false))
  const forbiddenDevelopment = Object.keys(devDependencies ?? {}).filter((name) => !allowed(workspace, name, true))

  return { forbiddenRuntime, forbiddenDevelopment }
}

function checkRepositories() {
  const files = ts.sys.readDirectory(root, ['.ts', '.tsx'], undefined, [
    'packages/*/src/**/*',
    'packages/*/test/**/*',
    'apps/*/src/**/*',
    'apps/*/test/**/*',
    'apps/*/app/**/*',
    'apps/*/ui/**/*',
    'apps/*/*.*',
  ])

  const errors = checkArchitecture(files)

  return { files, errors }
}

function inspectImports() {
  const dir = mkdtempSync(join(root, 'apps/console/boundary-'))
  try {
    const prod = join(dir, 'imports.ts')
    const spec = join(dir, 'imports.test.ts')
    writeFileSync(prod, "import '@blotato/contracts'; export * from '@blotato/database/queue'")
    writeFileSync(spec, "import('@blotato/database/queue'); require('@blotato/instagram')")
    const errors = checkArchitecture([prod, spec])

    const productionError = errors[0]

    const testError = errors[1]

    return { errors, productionError, testError }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function inspectPaths() {
  const dir = mkdtempSync(join(root, 'packages', 'domain', 'boundary-'))
  try {
    const file = join(dir, 'imports.ts')
    writeFileSync(
      file,
      `
      import '../src/review.ts'
      export * from '../../database/src/queue.ts'
      import('../../../apps/console/edge.ts')
      require('../../contracts/src/model.ts')
      type T = import('../../contracts/src/model.ts').Tenant
    `,
    )
    const errors = checkArchitecture([file])

    return { errors }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function inspectTransactions() {
  const dir = mkdtempSync(join(tmpdir(), 'repository-check-'))
  try {
    const file = join(dir, 'repo.ts')
    const model = join(src, 'database.ts')
    writeFileSync(
      file,
      `
      import type { Database, Transaction as Session } from ${JSON.stringify(model)}
      declare const db: Database
      function find(id: string, trx?: Session) { return (trx ?? db).selectFrom('tenants') }
      declare function read(db: Database): void
      class Profiles {
        required(session: Session, id: string) { return find(id, session) }
        wrong(trx?: Database) {}
        skipped(trx?: Session) { return find('a') }
        bypass(trx?: Session) { return db.selectFrom('tenants') }
        first(session?: Session) { if (session) read(session) }
        valid(session?: Session) { return find('a', session) }
      }
    `,
    )
    const violations = checkArchitecture([file]).map((error) => error.match(/transaction-[a-z]+:/)?.[0])

    return { violations }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function allowed(workspace: string, name: string, development: boolean) {
  if (!name.startsWith('@blotato/')) return true
  const id = name.split('/')[1]
  const project = projects.find((p) => p.source === workspace)
  return (
    project?.dependencies?.some(
      (dep) =>
        dep.source === 'explicit' &&
        dep.id === id &&
        (dep.scope === 'production' || (development && dep.scope === 'development')),
    ) ?? false
  )
}

function checkArchitecture(files: string[]) {
  const program = ts.createProgram([join(src, 'database.ts'), ...files], {
    module: ts.ModuleKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2023,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  })
  const checker = program.getTypeChecker()
  const errors: string[] = []
  const model = program.getSourceFile(join(src, 'database.ts'))
  if (!model) throw new Error('Missing database module')
  function sharedType(name: string) {
    const alias = model?.statements.find((s) => ts.isTypeAliasDeclaration(s) && s.name.text === name)
    if (!alias) throw new Error(`Missing database type ${name}`)
    return checker.getTypeAtLocation(alias)
  }
  const transaction = sharedType('Transaction')
  const database = sharedType('Database')

  function report(node: ts.Node, message: string) {
    const file = node.getSourceFile()
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart())
    errors.push(`${relative(root, file.fileName)}:${line + 1}:${character + 1} ${message}`)
  }

  function isTransaction(node: ts.Node) {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(node))
    return type.symbol === transaction.symbol && checker.isTypeAssignableTo(type, transaction)
  }

  function usesTransaction(source: ts.Expression, active: ts.ParameterDeclaration) {
    while (ts.isParenthesizedExpression(source)) source = source.expression
    const declaration = checker.getSymbolAtLocation(source)?.valueDeclaration
    let value: ts.Expression | undefined = source
    if (declaration && ts.isVariableDeclaration(declaration)) value = declaration.initializer
    return (
      value &&
      ts.isBinaryExpression(value) &&
      value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      checker.getSymbolAtLocation(value.left) === checker.getSymbolAtLocation(active.name)
    )
  }

  function checkImport(node: ts.StringLiteralLike) {
    const file = node.getSourceFile().fileName
    const workspace = relative(root, file).split(sep)
    const project = workspace.slice(0, 2).join('/')
    const isTest = workspace[2] === 'test' || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
    if (!allowed(project, node.text, isTest))
      report(node, `workspace-import: ${project}/moon.yml does not allow ${node.text} here`)
    if (!node.text.startsWith('.')) return
    const target = relative(root, resolve(dirname(file), node.text)).split(sep)
    if (target[0] !== 'apps' && target[0] !== 'packages') return
    if (target[0] !== workspace[0] || target[1] !== workspace[1])
      report(node, 'workspace-import: use the public package export')
  }

  function visit(node: ts.Node, active?: ts.ParameterDeclaration) {
    if (ts.isCallExpression(node) && inlineRequiredRow(node))
      report(node, 'required-row-query: return executeTakeFirstOrThrow() directly from a named function')
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) checkImport(node.moduleSpecifier)
    }
    if (ts.isExternalModuleReference(node) && ts.isStringLiteralLike(node.expression)) checkImport(node.expression)
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const [source] = node.arguments
      if (source && ts.isStringLiteralLike(source)) checkImport(source)
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    )
      checkImport(node.argument.literal)
    if (ts.isFunctionLike(node) && !ts.isFunctionTypeNode(node)) {
      // Transaction callbacks receive a required handle from Kysely or atomic.
      const callback = ts.isCallExpression(node.parent) && (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
      for (const param of node.parameters) {
        const typed = isTransaction(param)
        if (!typed && !/^(trx|tx|transaction)$/.test(param.name.getText())) continue
        if (!typed) report(param, 'transaction-type: use the shared Transaction type')
        if (!callback) {
          if (param !== node.parameters.at(-1)) report(param, 'transaction-last: move the transaction to the end')
          if (!param.questionToken) report(param, 'transaction-optional: declare the parameter as trx?: Transaction')
        }
        active = param
      }
    }
    if (active && ts.isCallExpression(node)) {
      const args = node.arguments
      const target = checker.getResolvedSignature(node)?.declaration
      const last = target?.parameters.at(-1)
      const first = target?.parameters[0]
      if (first && checker.getTypeAtLocation(first) === database && args[0] && isTransaction(args[0])) {
        report(args[0], 'transaction-last: pass the database first and the optional transaction last')
      }
      if (target && last && ts.isParameter(last) && last.questionToken && isTransaction(last)) {
        const passed = args[target.parameters.length - 1]
        if (!passed || checker.getSymbolAtLocation(passed) !== checker.getSymbolAtLocation(active.name)) {
          report(node, `transaction-forwarding: pass ${active.name.getText()} to ${node.expression.getText()}`)
        }
      }
      const call = node.expression
      if (ts.isPropertyAccessExpression(call)) {
        let source: ts.Expression = call.expression
        if (call.name.text === 'execute') source = args[0]
        if (source && checker.getTypeAtLocation(source) === database && !usesTransaction(source, active)) {
          report(source, `transaction-bypass: use ${active.name.getText()} ?? ${source.getText()}`)
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, active))
  }

  const querySources: ts.SourceFile[] = []
  for (const file of files) {
    const source = program.getSourceFile(file)
    if (!source) throw new Error(`Unable to check ${file}`)
    const migration = /^migrations\/\d+_\w+\.ts$/.test(relative(src, file).split(sep).join('/'))
    if (file.startsWith(src + sep) && dirname(file) !== src && !migration)
      report(source, 'repository-location: only numbered migrations belong outside the database source root')
    if (/\/(?:packages\/(?:database|admin)|apps\/(?:api|worker))\/src\//.test(file)) querySources.push(source)
    checkTestEnv(source, checker, report)
    visit(source)
  }
  checkQueries(
    querySources,
    checker,
    (node) => checker.getTypeAtLocation(node) === database || isTransaction(node),
    report,
  )
  return errors
}

export { manifests, src }
