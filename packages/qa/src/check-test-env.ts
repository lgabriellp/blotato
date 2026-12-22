import ts from 'typescript'

const environment = /\.test-env\.tsx?$/
const scenario = /\.(test|spec)\.[cm]?[jt]sx?$/
const identity =
  /^(?:id|(?:tenant|session|event|contact|account|message|media|automation|conversation)_?id|person|username|handle|email|keyword)$/i
const randomCall = /^random\.\w+$/
const ambiguous = /^(?:send|post|receive|retry|redeliver)(?:Message|Event|Reply)$/

type Report = (node: ts.Node, message: string) => void

export function checkTestEnv(source: ts.SourceFile, checker: ts.TypeChecker, report: Report) {
  const isEnv = environment.test(source.fileName)
  const isTest = scenario.test(source.fileName)
  const conversationBehavior = /(?:^|[/.])conversation\.test\.tsx?$/.test(source.fileName)
  const classes: ts.ClassLikeDeclaration[] = []

  function declaration(name: ts.Node) {
    let symbol = checker.getSymbolAtLocation(name)
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    return symbol?.valueDeclaration
  }

  function isObject(node: ts.Node) {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(node))
    return (
      type.getProperties().length > 0 &&
      !checker.isArrayType(type) &&
      !type.getCallSignatures().length &&
      !!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection | ts.TypeFlags.Union))
    )
  }

  function checkSignature(fn: ts.SignatureDeclaration) {
    const [param] = fn.parameters
    if (!param) return
    if (fn.parameters.length > 1 || param.dotDotDotToken || !isObject(param)) {
      report(param, 'test-env-parameters: accept zero arguments or one named options object')
      return
    }
    const options = checker.getNonNullableType(checker.getTypeAtLocation(param))
    for (const field of options.getProperties()) {
      if (!/^(eventId|commentId|contactId|keyword|email|username)$/.test(field.name)) continue
      const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(field, param))
      if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.Unknown | ts.TypeFlags.Any))
        report(param, `test-env-type: use the generated type for ${field.name} from @bloatato/testing/random`)
    }
  }

  function checkMethod(member: ts.ClassElement) {
    if (ts.isConstructorDeclaration(member)) {
      checkSignature(member)
      return
    }
    if (!member.name) return
    const name = member.name.getText()
    const value = ts.isPropertyDeclaration(member) && member.initializer
    if (value && !ts.isFunctionExpression(value) && !ts.isArrowFunction(value)) {
      const signature = checker.getTypeAtLocation(value).getCallSignatures()[0]?.declaration
      if (signature && !signature.getSourceFile().isDeclarationFile && !ts.isJSDocSignature(signature))
        checkSignature(signature)
      if (cached(value)) report(value, 'test-env-cache: generate inputs per call and pass shared values explicitly')
      return
    }
    const fn = value || member
    if (!ts.isMethodDeclaration(fn) && !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn) && !ts.isGetAccessor(fn))
      return
    checkSignature(fn)
    if (ambiguous.test(name)) report(member.name, 'test-env-channel: name the DM or comment action')
    if (name.startsWith('setup') && fn.body) {
      function checkSetup(node: ts.Node) {
        if (
          ts.isCallExpression(node) &&
          /^this\.(receive|redeliver|sendComment|sendDm|notify|performInteractions|processInteraction|processOutbox)/.test(
            callName(node),
          )
        )
          report(node, 'test-env-setup: run the interactions explicitly in the test')
        ts.forEachChild(node, checkSetup)
      }
      checkSetup(fn.body)
    }
    if (!/^get[A-Z]/.test(name) && !ts.isGetAccessor(fn)) return
    function readOnly(node: ts.Node) {
      if (
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          node.left.getText().startsWith('this.')) ||
        ((ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator) &&
          node.operand.getText().startsWith('this.')) ||
        (ts.isCallExpression(node) &&
          /^this\..*\.(push|pop|splice|shift|unshift|sort|reverse|clear|set|add|delete)$/.test(
            node.expression.getText(),
          ))
      )
        report(node, 'test-env-getter: return observations without changing the environment')
      ts.forEachChild(node, readOnly)
    }
    if (fn.body) readOnly(fn.body)
  }

  function returns(call: ts.CallExpression, matches: (value: ts.Expression) => boolean) {
    let target: ts.Node | undefined = declaration(call.expression)
    if (target && ts.isVariableDeclaration(target)) target = target.initializer
    if (
      !target ||
      !(
        ts.isFunctionDeclaration(target) ||
        ts.isArrowFunction(target) ||
        ts.isFunctionExpression(target) ||
        ts.isMethodDeclaration(target)
      ) ||
      !target.body
    )
      return false
    if (!ts.isBlock(target.body)) return matches(target.body)
    return target.body.statements.some(
      (statement) => ts.isReturnStatement(statement) && !!statement.expression && matches(statement.expression),
    )
  }

  function generated(node: ts.Node) {
    return ts.isCallExpression(node) && randomCall.test(node.expression.getText())
  }

  function cached(node: ts.Node): boolean {
    if (ts.isFunctionLike(node)) return false
    if (ts.isCallExpression(node)) return generated(node) || returns(node, generated)
    return !!ts.forEachChild(node, cached)
  }

  function fixed(value: ts.Expression, seen = new Set<ts.Node>()): boolean {
    if (seen.has(value)) return false
    seen.add(value)
    if (ts.isStringLiteralLike(value)) return !!value.text.trim()
    if (ts.isNumericLiteral(value)) return true
    if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value))
      return fixed(value.expression, seen)
    if (
      ts.isBinaryExpression(value) &&
      [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(value.operatorToken.kind)
    )
      return fixed(value.right, seen)
    if (ts.isIdentifier(value)) {
      let target = declaration(value)
      if (ts.isShorthandPropertyAssignment(value.parent))
        target = checker.getShorthandAssignmentValueSymbol(value.parent)?.valueDeclaration
      if (target && ts.isVariableDeclaration(target) && target.initializer) return fixed(target.initializer, seen)
    }
    if (ts.isCallExpression(value)) return returns(value, (expr) => fixed(expr, seen))
    return false
  }

  function checkInput(key: string, value: ts.Expression, options = false) {
    if (!identity.test(key) && !(options && key === 'text')) return
    if (fixed(value)) report(value, 'test-env-input: generate a fresh value or pass a named scenario input')
    if (options && /(?:^|\?\?|\|\|)\s*this\./.test(value.getText()))
      report(value, 'test-env-cache: pass reused values explicitly')
  }

  function checkOptions(value: ts.Expression, seen = new Set<ts.Node>()) {
    if (seen.has(value)) return
    seen.add(value)
    if (ts.isIdentifier(value)) {
      const target = declaration(value)
      if (target && ts.isVariableDeclaration(target) && target.initializer) checkOptions(target.initializer, seen)
    }
    if (!ts.isObjectLiteralExpression(value)) return
    for (const p of value.properties) {
      if (ts.isPropertyAssignment(p)) checkInput(p.name.getText(), p.initializer, true)
      if (ts.isShorthandPropertyAssignment(p)) checkInput(p.name.text, p.name, true)
      if (ts.isSpreadAssignment(p)) checkOptions(p.expression, seen)
    }
  }

  function callName(call: ts.CallExpression) {
    const name = call.expression.getText()
    let root = call.expression
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = root.expression
    if (!ts.isIdentifier(root)) return name
    const binding = checker.getSymbolAtLocation(root)?.declarations?.[0]
    if (binding && ts.isImportSpecifier(binding) && binding.propertyName)
      return binding.propertyName.text + name.slice(root.text.length)
    return name
  }

  function checkCase(call: ts.CallExpression) {
    const callback = call.arguments.find((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
    if (!callback || !ts.isBlock(callback.body)) {
      report(call, 'test-env-case: use a block with its own TestEnv')
      return
    }
    const [first] = callback.body.statements
    const env = first && ts.isVariableStatement(first) && first.declarationList.declarations[0]?.initializer
    const cls = env && ts.isNewExpression(env) && declaration(env.expression)
    if (
      !cls ||
      !ts.isClassDeclaration(cls) ||
      cls.name?.text !== 'TestEnv' ||
      !environment.test(cls.getSourceFile().fileName) ||
      !/^const\s+env\s*=\s*new\s+TestEnv\s*\(\s*\)\s*;?$/.test(first.getText())
    )
      report(
        first || callback,
        'test-env-case: start with const env = new TestEnv() imported from its own .test-env.ts(x) file',
      )
    let action = false
    let observation = false
    let checkedIndex = false
    let transition: ts.CallExpression | undefined
    function namedIndex(value: ts.Node) {
      return ts.isPropertyAccessExpression(value) && value.expression.getText() === 'stepNames'
    }
    function checksIndex(node: ts.CallExpression) {
      let value = node.arguments[0]
      if (value && ts.isAwaitExpression(value)) value = value.expression
      if (!value || !ts.isCallExpression(value)) return false
      const matcher = node.parent
      if (!ts.isPropertyAccessExpression(matcher) || !ts.isCallExpression(matcher.parent)) return false
      const [expected] = matcher.parent.arguments
      if (!conversationBehavior) {
        if (
          /^env\.get\w*(?:StepIndex(?:es)?|WaitingStep|PendingStep)$/.test(callName(value)) &&
          /^(?:toBe|toEqual|toStrictEqual)$/.test(matcher.name.text) &&
          expected
        )
          checkLiteralIndexes(expected)
        return false
      }
      if (transition && callName(transition) === 'env.performInteractions' && !checkedIndex) {
        if (
          callName(value) !== 'env.getStepIndexes' ||
          matcher.name.text !== 'toEqual' ||
          !expected ||
          !ts.isArrayLiteralExpression(expected)
        )
          return false
        if (
          !expected.elements.length ||
          !expected.elements.every((item) => namedIndex(item) || item.getText() === 'undefined')
        )
          report(expected, 'test-env-index: list each interaction’s named index or undefined')
        return true
      }
      if (callName(value) !== 'env.getStepIndex') return false
      if (matcher.name.text === 'toBeUndefined') return true
      if (matcher.name.text !== 'toBe' || matcher.parent.arguments.length !== 1) return false
      if (!namedIndex(expected))
        report(expected, 'test-env-index: use a named index from stepNames, such as stepNames.waitForEmailDm')
      return true
    }
    function checkLiteralIndexes(node: ts.Node) {
      if (ts.isArrayLiteralExpression(node)) {
        for (const element of node.elements) checkLiteralIndexes(element)
        return
      }
      if (ts.isNumericLiteral(node) || ts.isPrefixUnaryExpression(node) || ts.isBinaryExpression(node)) {
        report(node, 'test-env-index: derive the index from the automation’s stepNames')
      }
    }
    function inspect(node: ts.Node) {
      if (ts.isPropertyAssignment(node) && /^(stepIndex|step_index|step)$/.test(node.name.getText()))
        checkLiteralIndexes(node.initializer)
      if (ts.isCallExpression(node)) {
        const callee = callName(node)
        if (/^env\.(?!setup|get)\w+$/.test(callee)) {
          action = true
          if (conversationBehavior) {
            if (!checkedIndex) report(node, 'test-env-index: assert the step index before each interaction')
            checkedIndex = false
            transition = node
          }
        }
        if (
          conversationBehavior &&
          /^env\.get\w*(?:Status|Actions|PendingJobs|Delivery|Deliveries|StepState)$/.test(callee)
        )
          report(node, 'test-env-layer: check delivery state in the queue or database suite')
        if (callee === 'expect') {
          observation = true
          if (checksIndex(node)) checkedIndex = true
          if (!/^\s*(?:await\s+)?env\.get[A-Z]\w*\(/.test(node.arguments[0]?.getText() || ''))
            report(node, 'test-env-observation: assert against an env.get…() result')
        }
      }
      ts.forEachChild(node, inspect)
    }
    inspect(callback.body)
    if (transition && !checkedIndex)
      report(transition, 'test-env-index: assert the resulting step index after the interaction')
    if (!action || !observation) report(callback, 'test-env-flow: exercise an action and assert an observation')
  }

  function visit(node: ts.Node) {
    if (ts.isClassLike(node)) {
      classes.push(node)
      if (node.name?.text === 'TestEnv') {
        if (node.heritageClauses?.some((c) => c.token === ts.SyntaxKind.ExtendsKeyword))
          report(node, 'test-env-file: keep the environment in its own file without an inherited base class')
        if (
          !isEnv ||
          !ts.isSourceFile(node.parent) ||
          !ts.isClassDeclaration(node) ||
          !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
        )
          report(node, 'test-env-file: export TestEnv from its own .test-env.ts or .test-env.tsx file')
        for (const member of node.members) checkMethod(member)
      }
    }
    if (isTest && ts.isCallExpression(node)) {
      const callee = callName(node)
      if (/^(?:it|test|base)(?:\.(?:concurrent|skip|only))?(?:\.each\([\s\S]*\))?$/.test(callee)) checkCase(node)
      if (/^env\.\w+$/.test(callee)) {
        const [arg] = node.arguments
        if (arg && (node.arguments.length > 1 || !isObject(arg)))
          report(arg, 'test-env-parameters: pass one options object')
        if (arg) checkOptions(arg)
      }
    }
    if (
      (isTest || isEnv || source.fileName.includes('/test/')) &&
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isSourceFile(node.parent.parent.parent) &&
      cached(node.initializer)
    )
      report(node, 'test-env-cache: generate inputs inside a scenario')
    if (isEnv || (/\/test\//.test(source.fileName) && !isTest)) {
      if (ts.isCallExpression(node) && callName(node) === 'expect')
        report(node, 'test-env-assert: keep assertions in the test')
      if (ts.isPropertyAssignment(node) && !['id', 'message_id'].includes(node.name.getText()))
        checkInput(node.name.getText(), node.initializer)
      if (
        (ts.isBindingElement(node) ||
          ts.isParameter(node) ||
          ts.isVariableDeclaration(node) ||
          ts.isPropertyDeclaration(node)) &&
        node.initializer
      ) {
        checkInput(node.name.getText(), node.initializer, !ts.isVariableDeclaration(node))
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.left.getText().startsWith('this.') &&
        cached(node.right)
      )
        report(node, 'test-env-cache: generate inputs per call and pass shared values explicitly')
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (isEnv && (classes.length !== 1 || classes[0]?.name?.text !== 'TestEnv'))
    report(source, 'test-env-file: each environment file must contain exactly one TestEnv class')
}
