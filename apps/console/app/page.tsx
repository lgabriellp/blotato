'use client'

import type { ConsoleData } from '@blotato/contracts'
import { useEffect, useState } from 'react'
import { Console } from '../ui/console'
import { track } from '../ui/usage'

function firstVisit() {
  const key = 'blotato.presentation.seen'
  try {
    if (localStorage.getItem(key)) return false
    localStorage.setItem(key, 'true')
  } catch {
    // The explicit return link still works when the browser blocks storage.
  }
  return location.hash !== '#console'
}

export default function Page() {
  const [initial, setInitial] = useState<ConsoleData>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (firstVisit()) {
      location.replace('/presentation.html')
      return
    }
    const controller = new AbortController()
    fetch('/api/console', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        const data = await response.json()
        if (controller.signal.aborted) return
        setInitial(data)
        track('console.opened')
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [])
  return (
    <>
      <LoadStatus loaded={!!initial} failed={failed} />
      <Console initial={initial} />
    </>
  )
}

function LoadStatus({ loaded, failed }: { loaded: boolean; failed: boolean }) {
  if (loaded) return null
  return (
    <main className="panel" role="status">
      <LoadMessage failed={failed} />
    </main>
  )
}

function LoadMessage({ failed }: { failed: boolean }) {
  if (!failed) return 'Loading console…'
  return (
    <>
      Unable to load the console.{' '}
      <button type="button" className="button" onClick={() => location.reload()}>
        Retry
      </button>
    </>
  )
}
