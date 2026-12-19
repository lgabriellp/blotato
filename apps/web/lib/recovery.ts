import { log, runJobs, type Settings } from './jobs'
import { database } from './local'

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
