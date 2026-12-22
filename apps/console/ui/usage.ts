export const usageEvents = [
  'presentation.opened',
  'presentation.completed',
  'presentation.skipped',
  'presentation.full.opened',
  'presentation.full.completed',
  'presentation.full.skipped',
  'console.opened',
  'design_system.opened',
  'automation.created',
  'sandbox.started',
  'github.clicked',
] as const

export function track(event: (typeof usageEvents)[number]) {
  if (location.protocol !== 'https:') return
  void fetch(`/api/usage/${event}`, { method: 'POST', keepalive: true, credentials: 'omit' }).catch(() => {
    console.debug('Usage tracking unavailable')
  })
}
