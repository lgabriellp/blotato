type Env = { API: { fetch(request: Request): Promise<Response> } }

export default {
  async fetch(request: Request, env: Env) {
    if (!new URL(request.url).pathname.startsWith('/api/')) return new Response(null, { status: 404 })
    // Preserve the public hostname, verification query and signed webhook body.
    return env.API.fetch(request)
  },
}
