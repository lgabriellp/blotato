import ts from 'typescript'

const execution = /^(execute|executeTakeFirst|executeTakeFirstOrThrow|executeQuery)$/
const iteration = /^(map|flatMap|forEach|reduce|reduceRight|filter|find|findIndex|findLast|findLastIndex|some|every)$/

function memberName(expr: ts.Expression) {
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression))
    return expr.argumentExpression.text
  return ''
}

export function inlineRequiredRow(node: ts.CallExpression) {
  if (memberName(node.expression) !== 'executeTakeFirstOrThrow') return false
  const parent = node.parent
  if (ts.isArrowFunction(parent) && ts.isVariableDeclaration(parent.parent)) return false
  if (!ts.isReturnStatement(parent) || !ts.isBlock(parent.parent)) return true
  const owner = parent.parent.parent
  return !(
    ts.isFunctionDeclaration(owner) ||
    ts.isMethodDeclaration(owner) ||
    ((ts.isFunctionExpression(owner) || ts.isArrowFunction(owner)) && ts.isVariableDeclaration(owner.parent))
  )
}

// Consumers claim one durable job at a time. Recovery records each remote observation under its own lock.
function sequentialJob(owner: ts.Node, target: ts.Node) {
  if (!owner.getSourceFile().fileName.endsWith('/apps/worker/src/jobs.ts')) return false
  if (!ts.isFunctionDeclaration(owner) || !ts.isFunctionDeclaration(target)) return false
  const caller = owner.name?.text
  const callee = target.name?.text
  if (caller === 'reconcileDeliveries') return callee === 'recordDeliveryHistory'
  if (caller === 'runJobs' && callee === 'reconcileDeliveries') return true
  return (
    (caller === 'runJobs' || caller === 'drainTestTenant') && (callee === 'processInbox' || callee === 'processOutbox')
  )
}

export function checkQueries(
  sources: ts.SourceFile[],
  checker: ts.TypeChecker,
  isDatabase: (node: ts.Node) => boolean,
  report: (node: ts.Node, message: string) => void,
) {
  const queries = new Set<ts.Node>()
  const callers = new Map<ts.Node, Set<ts.Node>>()
  const repeated: { site: ts.Node; target: ts.Node; owner: ts.Node }[] = []

  function connect(owner: ts.Node, target: ts.Node | undefined, site: ts.Node, loop: boolean) {
    if (!target || target.getSourceFile().isDeclarationFile) return
    const uses = callers.get(target) ?? new Set()
    uses.add(owner)
    callers.set(target, uses)
    if (loop) repeated.push({ owner, target, site })
    if (ts.isFunctionLike(target) && target.parameters.some(isDatabase)) queries.add(target)
  }

  function visit(node: ts.Node, owner: ts.Node, loop: boolean) {
    if (ts.isFunctionLike(node)) {
      owner = node
      loop = false
    }
    if (ts.isCallExpression(node)) {
      const method = memberName(node.expression)
      if (execution.test(method)) {
        if (queriesInScope.has(owner)) report(node, 'one-query-per-function: extract a named repository function')
        queriesInScope.add(owner)
        queries.add(owner)
        if (
          ts.isSourceFile(owner) ||
          (!ts.isFunctionDeclaration(owner) &&
            !ts.isMethodDeclaration(owner) &&
            !ts.isVariableDeclaration(owner.parent) &&
            !(ts.isFunctionExpression(owner) && owner.name))
        )
          report(node, 'named-query: execute queries in named repository functions')
      }
      connect(owner, checker.getResolvedSignature(node)?.declaration, node, loop)
      for (const arg of node.arguments) {
        if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
          connect(owner, arg, arg, loop || iteration.test(method))
          continue
        }
        if (iteration.test(method) && arg === node.arguments[0]) {
          connect(owner, checker.getTypeAtLocation(arg).getCallSignatures()[0]?.declaration, arg, true)
        }
      }
    }
    ts.forEachChild(node, (child) => {
      const repeats =
        ts.isIterationStatement(node, false) &&
        (child === node.statement ||
          ts.isDoStatement(node) ||
          ts.isWhileStatement(node) ||
          (ts.isForStatement(node) && child !== node.initializer))
      visit(child, owner, loop || repeats)
    })
  }

  const queriesInScope = new Set<ts.Node>()
  for (const source of sources) visit(source, source, false)
  // Propagate through wrappers, including recursive calls, before checking iteration sites.
  for (const target of queries) {
    for (const caller of callers.get(target) ?? []) queries.add(caller)
  }
  for (const { owner, site, target } of repeated) {
    if (queries.has(target) && !sequentialJob(owner, target))
      report(site, 'no-queries-in-loops: batch database calls outside the iteration')
  }
}
