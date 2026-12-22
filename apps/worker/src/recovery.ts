import { log, type Settings } from '@blotato/contracts/settings'
import type { Database } from '@blotato/database'
import { runJobs } from './jobs.ts'

const global = globalThis as typeof globalThis & { recoveryStarted?: boolean }
export function startRecovery(database: () => Promise<Database>, settings: Settings) {
  if (global.recoveryStarted) return
  global.recoveryStarted = true
  async function sweep() {
    try {
      await runJobs(await database(), settings, true)
    } catch {
      log('recovery.failed')
    } finally {
      setTimeout(sweep, 15 * 60_000).unref()
    }
  }
  void sweep()
}
