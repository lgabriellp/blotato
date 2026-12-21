import { InputError } from '@bloatato/contracts'
import { log } from '@bloatato/contracts/settings'
import { queuesReady } from '@bloatato/database/queue'
import { InvalidWebhook, instagramEvents } from '@bloatato/instagram/webhooks'
import type { WithDatabase } from './http.ts'

export function readJson(text: string, message: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) throw new InputError(message, { cause: error })
    throw error
  }
}

export function parseEvents(raw: ArrayBuffer) {
  try {
    return instagramEvents(readJson(new TextDecoder().decode(raw), 'Invalid JSON.'))
  } catch (error) {
    if (error instanceof InputError || error instanceof InvalidWebhook) return null
    throw error
  }
}

export async function ready(withDatabase: WithDatabase) {
  try {
    return await withDatabase(queuesReady)
  } catch (error) {
    log('health.unavailable', { status: (error instanceof Error && error.name) || 'unknown' })
    return false
  }
}
