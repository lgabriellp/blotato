export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && (process.env.INSTAGRAM_TOKENS || process.env.INSTAGRAM_HISTORY_TOKENS)) {
    const { startRecovery } = await import('./lib/recovery')
    startRecovery()
  }
}
