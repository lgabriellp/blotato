export type Settings = {
  INSTAGRAM_TOKENS?: string
  INSTAGRAM_HISTORY_TOKENS?: string
  INSTAGRAM_APP_SECRET?: string
  INSTAGRAM_VERIFY_TOKEN?: string
}

export function log(
  event: string,
  fields: {
    tenant_id?: string
    execution_id?: string
    step_index?: number
    status?: string
    attempts?: number
    queue_id?: string
    count?: number
  } = {},
) {
  console.info(JSON.stringify({ event, ...fields }))
}
