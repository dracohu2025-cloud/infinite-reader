interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferredPrompt: BeforeInstallPromptEvent | null = null
const installListeners = new Set<() => void>()

function notifyInstallListeners() {
  for (const listener of installListeners) listener()
}

export function canInstallPwa(): boolean {
  return deferredPrompt !== null
}

export function subscribePwaInstall(listener: () => void): () => void {
  installListeners.add(listener)
  return () => { installListeners.delete(listener) }
}

export async function promptPwaInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const prompt = deferredPrompt
  if (!prompt) return 'unavailable'
  deferredPrompt = null
  notifyInstallListeners()
  try {
    await prompt.prompt()
    const { outcome } = await prompt.userChoice
    return outcome
  } catch {
    return 'dismissed'
  }
}

/** Ask the active Service Worker to cache extra asset URLs (e.g. font subsets) if not already cached. */
export function warmServiceWorkerUrls(urls: readonly string[]): void {
  if (!urls.length || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  const list = [...new Set(urls.filter((u) => typeof u === 'string' && u.length > 0))]
  if (!list.length) return
  const controller = navigator.serviceWorker.controller
  if (controller) {
    controller.postMessage({ type: 'WARM_URLS', urls: list })
    return
  }
  void navigator.serviceWorker.ready
    .then((reg) => {
      reg.active?.postMessage({ type: 'WARM_URLS', urls: list })
    })
    .catch(() => undefined)
}

let initialized = false

/** Register the production Service Worker after initial page load and track PWA installability. */
export function initPwa(): void {
  if (initialized || typeof window === 'undefined') return
  initialized = true

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    deferredPrompt = event as BeforeInstallPromptEvent
    notifyInstallListeners()
  })

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null
    notifyInstallListeners()
  })

  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return

  const register = () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      /* Service Worker registration is best-effort (e.g. disabled in private browsing). */
    })
  }

  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}
