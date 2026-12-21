import { log, type Settings } from '@bloatato/contracts/settings'
import { database } from '@bloatato/database/local'
import { runJobs } from './jobs.ts'

const global = globalThis as typeof globalThis & { recoveryStarted?: boolean }
export function startRecovery() {
  if (global.recoveryStarted) return
  global.recoveryStarted = true
  async function sweep() {
    try {
      await runJobs(await database(), process.env as Settings, true)
    } catch {
      log('recovery.failed')
    } finally {
      setTimeout(sweep, 15 * 60_000).unref()
    }
  }
  void sweep()
}
