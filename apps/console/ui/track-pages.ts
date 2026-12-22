import { track } from './usage'

const path = location.pathname.replace(/\.html$/, '')
if (path === '/design-system') track('design_system.opened')
if (path === '/presentation') watchDeck('presentation')
if (path === '/full_presentation') watchDeck('presentation.full')

function watchDeck(deck: 'presentation' | 'presentation.full') {
  track(`${deck}.opened`)
  const last = document.querySelector('main > section:last-of-type')
  function checkCompletion() {
    if (!last || last.hasAttribute('hidden')) return
    removeEventListener('hashchange', checkCompletion)
    track(`${deck}.completed`)
  }
  addEventListener('hashchange', checkCompletion)
  checkCompletion()
  const link = document.querySelector('.console-return')
  link?.addEventListener('click', () => {
    if (link.closest('.cover-choice')) track(`${deck}.skipped`)
  })
  document.querySelector('a[href="https://github.com/lgabriellp/blotato"]')?.addEventListener('click', () => {
    track('github.clicked')
  })
}
