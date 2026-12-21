import type { createFakeGraph } from '../src/fake-instagram.ts'

export function graphStore(): Parameters<typeof createFakeGraph>[0] {
  const rows: { tenant: string; id: number; path: string; body: Record<string, unknown> }[] = []
  const privateReplies = new Set<string>()
  return {
    async deliveries(tenant) {
      return rows.filter((row) => row.tenant === tenant).map(({ id, path, body }) => ({ id, path, body }))
    },
    async record(tenant, path, body) {
      const comment = (body.recipient as { comment_id?: string } | undefined)?.comment_id
      if (comment) {
        const key = JSON.stringify([tenant, path, comment])
        if (privateReplies.has(key)) return
        privateReplies.add(key)
      }
      const id = rows.length + 1
      rows.push({ tenant, id, path, body })
      return { id }
    },
  }
}
