import { join } from 'node:path'
import { expect, test } from 'vitest'
import { manifests, src, TestEnv } from './architecture.test-env.ts'

test('repository scripts use TypeScript and workflows keep script bodies in source files', () => {
  const env = new TestEnv()

  env.inspectScripts()

  expect(env.getNonTypeScriptScripts()).toEqual([])
})

test('Moon resolves every workspace into an acyclic graph matching the dependsOn allowlist', () => {
  const env = new TestEnv()

  env.resolveDependencies()

  expect(env.getManifests()).toEqual([...manifests].sort())
  expect(env.getMismatches()).toEqual([])
})

test.each(manifests)('%s respects Moon dependsOn', (file) => {
  const env = new TestEnv()

  env.checkManifest({ file })

  expect(env.getForbiddenRuntime()).toEqual([])
  expect(env.getForbiddenDevelopment()).toEqual([])
})

test('workspace repositories follow the transaction and module conventions', { timeout: 30000 }, () => {
  const env = new TestEnv()

  env.checkRepositories()

  expect(env.getFiles()).toContain(join(src, 'database.ts'))
  expect(env.getErrors()).toEqual([])
})

test('only direct Moon dependencies are allowed, with development dependencies limited to tests', () => {
  const env = new TestEnv()

  env.inspectImports()

  expect(env.getImportErrors()).toHaveLength(2)
  expect(env.getProductionError()).toContain('imports.ts:1:')
  expect(env.getProductionError()).toContain('@blotato/database/queue')
  expect(env.getTestError()).toContain('@blotato/instagram')
})

test('relative module paths cannot cross workspace boundaries', () => {
  const env = new TestEnv()

  env.inspectPaths()

  expect(env.getPathErrors()).toHaveLength(4)
  expect(env.getPathErrors()).toEqual(Array(4).fill(expect.stringContaining('workspace-import:')))
})

test('repository queries are named, execute once per function and cannot hide in loop helpers', () => {
  const env = new TestEnv()
  env.inspectQueries()

  expect(env.getQueryErrors()).toEqual([
    'required-row-query:',
    'one-query-per-function:',
    'named-query:',
    'no-queries-in-loops:',
    'no-queries-in-loops:',
    'no-queries-in-loops:',
    'no-queries-in-loops:',
  ])
})

test('repository transaction parameters and forwarding are checked by type', () => {
  const env = new TestEnv()

  env.inspectTransactions()

  expect(env.getViolations()).toEqual([
    'transaction-last:',
    'transaction-optional:',
    'transaction-type:',
    'transaction-forwarding:',
    'transaction-bypass:',
    'transaction-last:',
  ])
})

test('an environment is exported from its own file and methods use named inputs and read-only observations', () => {
  const env = new TestEnv()
  env.inspectEnvironments({
    files: {
      'inline.test.ts': 'class TestEnv {}',
      'pair.test-env.ts': 'export class TestEnv {} class Extra {}',
      'valid.test-env.tsx':
        'export class TestEnv { sendDm({text}:{text:string}){return text} getStatus(){return 200} }',
      'valid.test.ts':
        "import {TestEnv} from './valid.test-env.tsx'; test('works',()=>{const env=new TestEnv(); env.sendDm({text: random.text()}); expect(env.getStatus()).toBe(200)})",
      'invalid.test-env.ts': `export class TestEnv {
   constructor(first:string, second:string){}
   private sendDm(value:string){}
   sendComment = (id:string, body:string) => body
   getStatus() { this.status++; return this.status }
   sendReply() {}
  }`,
    },
  })
  expect(env.getEnvironmentErrors()).toEqual([
    'test-env-file',
    'test-env-file',
    'test-env-parameters',
    'test-env-parameters',
    'test-env-parameters',
    'test-env-getter',
    'test-env-channel',
  ])
})

test('shared values are explicit and fixture defaults remain fresh across helpers', () => {
  const env = new TestEnv()
  env.inspectEnvironments({
    files: {
      'helper.ts': "export function user(){ return 'always-the-same' }",
      'example.test-env.ts': `import {user} from './helper.ts'
    import {expect as verify} from 'vitest'
    export class TestEnv {
      private contactId=random.contactId()
      setup({username=user()}:{username?:string}={}){ return username }
      sendDm({text=this.lastText}:{text?:string}={}){verify(text)}
      sendComment({eventId=random.eventId()}:{eventId?:string}={}){ return eventId }
      getStatus(){return 200}
    }`,
      'example.test.ts': `import {TestEnv} from './example.test-env.ts'
    test('invalid',()=>{const env=new TestEnv(); env.sendDm({text:'fixed'}); expect(200).toBe(200)})`,
    },
  })
  expect(env.getEnvironmentErrors()).toEqual([
    'test-env-cache',
    'test-env-type',
    'test-env-type',
    'test-env-input',
    'test-env-cache',
    'test-env-assert',
    'test-env-observation',
    'test-env-input',
  ])
})

test('conversation behavior checks the index before and after each interaction and keeps delivery details separate', () => {
  const env = new TestEnv()
  env.inspectEnvironments({
    files: {
      'sample.test-env.ts':
        'export class TestEnv {getStepIndex(){return 2} receiveDm(){} getPendingJobs(){return 0} getLatestDmDelivery(){return {}}}',
      'sample.conversation.test.ts': `import {TestEnv} from './sample.test-env.ts'
      const {stepNames} = defineSteps({receiveComment:trigger, askForEmailDm:dm, waitForEmailDm:wait, sendLinkDm:link})
      test('missing precondition',()=>{const env=new TestEnv(); env.receiveDm(); expect(env.getStepIndex()).toBe(stepNames.completed)})
      test('missing postcondition',()=>{const env=new TestEnv(); expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm); env.receiveDm()})
      test('missing intermediate check',()=>{const env=new TestEnv();expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm);env.receiveDm();env.receiveDm();expect(env.getStepIndex()).toBe(stepNames.completed)})
      test('delivery detail',()=>{const env=new TestEnv();expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm);env.receiveDm();expect(env.getStepIndex()).toBe(stepNames.completed);expect(env.getPendingJobs()).toBe(0)})
      test('DM delivery',()=>{const env=new TestEnv();expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm);env.receiveDm();expect(env.getStepIndex()).toBe(stepNames.completed);expect(env.getLatestDmDelivery()).toMatchObject({status:'accepted'})})
      test('shared checkpoint',()=>{const env=new TestEnv();expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm);env.receiveDm();expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm);env.receiveDm();expect(env.getStepIndex()).toBe(stepNames.completed)})
      test('literal index',()=>{const env=new TestEnv();expect(env.getStepIndex()).toBeUndefined();env.receiveDm();expect(env.getStepIndex()).toBe(2)})`,
      'sample-processing.test.ts': `import {TestEnv} from './sample.test-env.ts'
      test('queue',()=>{const env=new TestEnv();env.receiveDm();expect(env.getPendingJobs()).toBe(1)})`,
    },
  })
  expect(env.getEnvironmentErrors()).toEqual([
    'test-env-index',
    'test-env-index',
    'test-env-index',
    'test-env-layer',
    'test-env-layer',
    'test-env-index',
  ])
})

test('conversation setup leaves interactions to the test and a sequence checks every resulting index', () => {
  const env = new TestEnv()
  env.inspectEnvironments({
    files: {
      'sample.conversation.test-env.ts': `export class TestEnv {
        setupAutomation() {}
        setupWaitingForEmailDm() { this.receiveComment() }
        receiveComment() {}
        performInteractions() {}
        getStepIndex() {}
        getStepIndexes() { return [] }
      }`,
      'sample.conversation.test.ts': `import {TestEnv} from './sample.conversation.test-env.ts'
        test('named results', () => {
          const env = new TestEnv()
          env.setupAutomation()
          expect(env.getStepIndex()).toBeUndefined()
          env.performInteractions()
          expect(env.getStepIndexes()).toEqual([stepNames.waitForEmailDm, stepNames.completed])
        })
        test('only the last index', () => {
          const env = new TestEnv()
          expect(env.getStepIndex()).toBeUndefined()
          env.performInteractions()
          expect(env.getStepIndex()).toBe(stepNames.completed)
        })
        test('numeric indexes', () => {
          const env = new TestEnv()
          expect(env.getStepIndex()).toBeUndefined()
          env.performInteractions()
          expect(env.getStepIndexes()).toEqual([2, 4])
        })`,
    },
  })
  expect(env.getEnvironmentErrors()).toEqual(['test-env-setup', 'test-env-index', 'test-env-index'])
})

test('processing and UI tests keep interactions visible and derive step indexes from the automation', () => {
  const env = new TestEnv()
  env.inspectEnvironments({
    files: {
      'sample.test-env.ts': `export class TestEnv {
 setupAutomation(){this.sendDm()}
 sendDm(){}
 getResponseStepIndex(){return 1}
 getDelivery(){return {}}
 }`,
      'sample.test.ts': `import {TestEnv} from './sample.test-env.ts'
 test('literal',()=>{const env=new TestEnv();env.sendDm();expect(env.getResponseStepIndex()).toBe(1)})
 test('arithmetic',()=>{const env=new TestEnv();env.sendDm();expect(env.getDelivery()).toMatchObject({step_index: step + 1})})
 test('named',()=>{const env=new TestEnv();env.sendDm();expect(env.getResponseStepIndex()).toBe(flow.stepNames.waitForEmailDm)})`,
    },
  })
  expect(env.getEnvironmentErrors()).toEqual(['test-env-setup', 'test-env-index', 'test-env-index'])
})
