import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { isLandingRoute } from './route/entry'
import { initPwa } from './pwa/register'
import { t } from './i18n'
import './index.css'

const isSharedPodcast = location.pathname.startsWith('/s/')
if (!isSharedPodcast) initPwa()

function applyReaderShellMeta() {
  document.querySelector('meta[name="viewport"]')?.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1, user-scalable=no')
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#0b0705')
}

// Public share pages and the landing page stay isolated from reader storage and account initialization.
const landing = !isSharedPodcast && isLandingRoute(location.pathname, location.search)
if (!landing && !isSharedPodcast) applyReaderShellMeta()
const render = (Page: React.ComponentType) => createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense fallback={<div className="entry-loading" role="status"><span>Infinite Reader</span><small>{t('Loading…')}</small></div>}>
      <Page />
    </Suspense>
  </StrictMode>,
)
if (isSharedPodcast) {
  render(lazy(() => import('./ui/SharedPodcastPage')))
} else if (landing) {
  // Keep the complete prerendered page visible while the interactive bundle loads.
  // If the user visits `/` while offline without the landing bundle cached, enter the offline shelf seamlessly.
  void import('./ui/Landing').then(({ default: Page }) => render(Page)).catch(() => {
    history.replaceState(null, '', '/shelf')
    applyReaderShellMeta()
    render(lazy(() => import('./App')))
  })
} else {
  render(lazy(() => import('./App')))
}
