import { z } from 'zod'

export const instagramTokens = z.record(z.string().min(1), z.string().min(1))

export type Settings = {
  SMOKE_TOKEN_HASH?: string
  INSTAGRAM_TOKENS?: string
  INSTAGRAM_HISTORY_TOKENS?: string
  INSTAGRAM_APP_SECRET?: string
  INSTAGRAM_VERIFY_TOKEN?: string
}

export function log(
  event: string,
  fields: {
    tenant_id?: string
    conversation_id?: string
    step_index?: number
    status?: string
    attempts?: number
    queue_id?: string
    count?: number
  } = {},
) {
  console.info(JSON.stringify({ event, ...fields }))
}
