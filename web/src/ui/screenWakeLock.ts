export interface WakeLockSentinelLike {
  readonly released?: boolean
  release(): Promise<void>
  addEventListener?(type: 'release', listener: () => void, options?: AddEventListenerOptions): void
  removeEventListener?(type: 'release', listener: () => void): void
}

export interface WakeLockNavigatorLike {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>
  }
}

export interface WakeLockDocumentLike {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

export interface WakeLockActivityTargetLike {
  addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void
  removeEventListener(type: string, listener: () => void, options?: EventListenerOptions): void
}

export interface ScreenWakeLockEnv {
  navigator?: WakeLockNavigatorLike | null
  document?: WakeLockDocumentLike | null
  target?: WakeLockActivityTargetLike | null
  setTimeout?: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>
  clearTimeout?: (id: ReturnType<typeof globalThis.setTimeout>) => void
  now?: () => number
}

export interface ScreenWakeLockState {
  active: boolean
  minutes: number
}

export interface ScreenWakeLockController {
  readonly supported: boolean
  update(next: ScreenWakeLockState): void
  markActivity(): void
  destroy(): void
}

const GESTURE_EVENTS = ['pointerdown', 'touchstart', 'keydown'] as const
const PASSIVE_ACTIVITY_EVENTS = ['wheel', 'scroll'] as const
const TIMER_REARM_THROTTLE_MS = 1_000

export function isScreenWakeLockSupported(
  nav: WakeLockNavigatorLike | null | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): boolean {
  return typeof nav?.wakeLock?.request === 'function'
}

/**
 * Pure native Screen Wake Lock controller with inactivity auto-release.
 * Holds a screen wake lock only while actively reading and visible, releasing it
 * after `minutes` without user activity or immediately on hide / close / off.
 */
export function createScreenWakeLockController(env: ScreenWakeLockEnv = {}): ScreenWakeLockController {
  const nav = env.navigator !== undefined ? env.navigator : typeof navigator !== 'undefined' ? navigator : null
  const doc = env.document !== undefined ? env.document : typeof document !== 'undefined' ? document : null
  const target = env.target !== undefined ? env.target : typeof window !== 'undefined' ? window : null
  const setTimer = env.setTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms))
  const clearTimer = env.clearTimeout ?? ((id) => globalThis.clearTimeout(id))
  const now = env.now ?? (() => Date.now())

  const supported = isScreenWakeLockSupported(nav)
  let disposed = false
  let active = false
  let minutes = 0
  let idleExpired = false
  let listenersAttached = false
  let sentinel: WakeLockSentinelLike | null = null
  let sentinelReleaseHandler: (() => void) | null = null
  let requestSeq = 0
  let inFlight = false
  let idleTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  let lastTimerArmAt = -Infinity

  const shouldHoldLock = () =>
    !disposed && supported && active && minutes > 0 && !idleExpired && doc?.visibilityState === 'visible'

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimer(idleTimer)
      idleTimer = null
    }
    lastTimerArmAt = -Infinity
  }

  const detachSentinel = () => {
    const current = sentinel
    const handler = sentinelReleaseHandler
    sentinel = null
    sentinelReleaseHandler = null
    if (current && handler) current.removeEventListener?.('release', handler)
    return current
  }

  const releaseLock = () => {
    requestSeq++
    inFlight = false
    const current = detachSentinel()
    if (current && !current.released) {
      void current.release().catch(() => undefined)
    }
  }

  const armIdleTimer = (force = false) => {
    if (!shouldHoldLock()) {
      clearIdleTimer()
      return
    }
    const ts = now()
    if (!force && idleTimer !== null && ts - lastTimerArmAt < TIMER_REARM_THROTTLE_MS) return
    clearIdleTimer()
    lastTimerArmAt = ts
    idleTimer = setTimer(() => {
      idleTimer = null
      lastTimerArmAt = -Infinity
      idleExpired = true
      releaseLock()
    }, minutes * 60_000)
  }

  const acquire = () => {
    if (!shouldHoldLock() || sentinel || inFlight) return
    const wakeLock = nav?.wakeLock
    if (!wakeLock) return
    const seq = ++requestSeq
    inFlight = true
    void wakeLock.request('screen').then(
      (nextSentinel) => {
        if (seq !== requestSeq || !shouldHoldLock()) {
          if (!nextSentinel.released) void nextSentinel.release().catch(() => undefined)
          return
        }
        inFlight = false
        sentinel = nextSentinel
        const onRelease = () => {
          if (sentinel === nextSentinel) {
            sentinel = null
            sentinelReleaseHandler = null
          }
        }
        sentinelReleaseHandler = onRelease
        nextSentinel.addEventListener?.('release', onRelease)
        if (nextSentinel.released) onRelease()
      },
      () => {
        if (seq === requestSeq) inFlight = false
      },
    )
  }

  const recordActivity = (retryOnMiss: boolean) => {
    if (disposed || !supported || !active || minutes <= 0 || doc?.visibilityState !== 'visible') return
    const wasExpired = idleExpired
    idleExpired = false
    armIdleTimer(wasExpired)
    if ((wasExpired || retryOnMiss) && !sentinel && !inFlight) acquire()
  }

  const onGesture = () => recordActivity(true)
  const onPassiveActivity = () => recordActivity(false)

  const onVisibilityChange = () => {
    if (disposed || !supported || !active || minutes <= 0) return
    if (doc?.visibilityState === 'visible') {
      idleExpired = false
      armIdleTimer(true)
      acquire()
    } else {
      clearIdleTimer()
      releaseLock()
    }
  }

  const attachListeners = () => {
    if (listenersAttached || !supported) return
    listenersAttached = true
    doc?.addEventListener('visibilitychange', onVisibilityChange)
    for (const event of GESTURE_EVENTS) target?.addEventListener(event, onGesture, { passive: true, capture: true })
    for (const event of PASSIVE_ACTIVITY_EVENTS) target?.addEventListener(event, onPassiveActivity, { passive: true, capture: true })
  }

  const detachListeners = () => {
    if (!listenersAttached) return
    listenersAttached = false
    doc?.removeEventListener('visibilitychange', onVisibilityChange)
    for (const event of GESTURE_EVENTS) target?.removeEventListener(event, onGesture, { capture: true })
    for (const event of PASSIVE_ACTIVITY_EVENTS) target?.removeEventListener(event, onPassiveActivity, { capture: true })
  }

  return {
    supported,
    update(next) {
      if (disposed) return
      const nextMinutes = Number.isFinite(next.minutes) && next.minutes > 0 ? next.minutes : 0
      const enabled = supported && next.active && nextMinutes > 0
      const changed = active !== next.active || minutes !== nextMinutes
      active = next.active
      minutes = nextMinutes
      if (!enabled) {
        idleExpired = false
        detachListeners()
        clearIdleTimer()
        releaseLock()
        return
      }
      attachListeners()
      if (doc?.visibilityState === 'visible') {
        if (changed) idleExpired = false
        armIdleTimer(changed)
        acquire()
      } else {
        clearIdleTimer()
        releaseLock()
      }
    },
    markActivity() {
      recordActivity(true)
    },
    destroy() {
      if (disposed) return
      disposed = true
      active = false
      minutes = 0
      idleExpired = false
      detachListeners()
      clearIdleTimer()
      releaseLock()
    },
  }
}
