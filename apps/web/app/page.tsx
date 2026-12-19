'use client'

import { useEffect, useState } from 'react'
import type { StudioData } from '../lib/model'
import { Studio } from '../ui/studio'

export default function Page() {
  const [initial, setInitial] = useState<StudioData>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/studio', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        setInitial(await response.json())
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [])
  if (initial) return <Studio initial={initial} />
  return (
    <main className="panel" role="status">
      {failed ? (
        <>
          Unable to load the studio.{' '}
          <button type="button" className="button" onClick={() => location.reload()}>
            Retry
          </button>
        </>
      ) : (
        'Loading studio…'
      )}
    </main>
  )
}
