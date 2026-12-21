'use client'

import type { ConsoleData } from '@bloatato/contracts'
import { useEffect, useState } from 'react'
import { Console } from '../ui/console'

export default function Page() {
  const [initial, setInitial] = useState<ConsoleData>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/console', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        setInitial(await response.json())
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [])
  if (initial) return <Console initial={initial} />
  return (
    <main className="panel" role="status">
      {failed && (
        <>
          Unable to load the console.{' '}
          <button type="button" className="button" onClick={() => location.reload()}>
            Retry
          </button>
        </>
      )}
      {!failed && 'Loading console…'}
    </main>
  )
}
