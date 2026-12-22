import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './random.test-env.ts'

test('each call generates fresh inputs and a repeated seed reproduces the sequence', () => {
  const env = new TestEnv()
  const seed = random.token()
  env.generate({ seed, count: 2 })
  env.generate({ seed, count: 2 })

  expect(env.getDistinctFields()).toEqual({ event: true, contact: true, username: true, keyword: true, email: true })
  expect(env.getSamples().slice(2)).toEqual(env.getSamples().slice(0, 2))
  expect(env.getSamples()[0]).toMatchObject({
    email: expect.stringMatching(/@example\.org$/),
    invalidEmail: expect.stringMatching(/@$/),
  })
})
