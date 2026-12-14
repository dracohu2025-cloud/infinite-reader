import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { isLandingRoute } from './route/entry'
import { initPwa } from './pwa/register'
import { t } from './i18n'
import './index.css'

initPwa()

function applyReaderShellMeta() {
  document.querySelector('meta[name="viewport"]')?.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1, user-scalable=no')
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#0b0705')
}

// The public page loads its own optional showcase, without reader storage or account initialization.
const landing = isLandingRoute(location.pathname, location.search)
if (!landing) applyReaderShellMeta()
const render = (Page: React.ComponentType) => createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense fallback={<div className="entry-loading" role="status"><span>Infinite Reader</span><small>{t('Loading…')}</small></div>}>
      <Page />
    </Suspense>
  </StrictMode>,
)
// Keep the complete prerendered page visible while the interactive bundle loads.
// If the user visits `/` while offline without the landing bundle cached, enter the offline shelf seamlessly.
if (landing) {
  void import('./ui/Landing').then(({ default: Page }) => render(Page)).catch(() => {
    history.replaceState(null, '', '/shelf')
    applyReaderShellMeta()
    render(lazy(() => import('./App')))
  })
} else {
  render(lazy(() => import('./App')))
}
