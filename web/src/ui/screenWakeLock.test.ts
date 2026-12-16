import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createScreenWakeLockController,
  isScreenWakeLockSupported,
  type WakeLockActivityTargetLike,
  type WakeLockDocumentLike,
  type WakeLockNavigatorLike,
  type WakeLockSentinelLike,
} from './screenWakeLock.ts'

class FakeSentinel implements WakeLockSentinelLike {
  released = false
  releaseCalls = 0
  private listeners = new Set<() => void>()

  async release() {
    this.releaseCalls++
    if (this.released) return
    this.released = true
    for (const fn of [...this.listeners]) fn()
  }

  triggerSystemRelease() {
    if (this.released) return
    this.released = true
    for (const fn of [...this.listeners]) fn()
  }

  addEventListener(_type: 'release', listener: () => void) {
    this.listeners.add(listener)
  }

  removeEventListener(_type: 'release', listener: () => void) {
    this.listeners.delete(listener)
  }
}

function createHarness() {
  let currentTime = 0
  let nextTimerId = 1
  const timers = new Map<number, { runAt: number; cb: () => void }>()
  let visibilityState: DocumentVisibilityState = 'visible'
  const docListeners = new Set<() => void>()
  const targetListeners = new Map<string, Set<() => void>>()
  const sentinels: FakeSentinel[] = []
  let nextResolver: ((mode: 'resolve' | 'reject') => void) | null = null
  let deferRequests = false
  let rejectNext = false
  let requestCount = 0

  const navigator: WakeLockNavigatorLike = {
    wakeLock: {
      request(type) {
        assert.equal(type, 'screen')
        requestCount++
        if (rejectNext) {
          rejectNext = false
          return Promise.reject(new Error('NotAllowedError'))
        }
        const sentinel = new FakeSentinel()
        sentinels.push(sentinel)
        if (!deferRequests) return Promise.resolve(sentinel)
        return new Promise<WakeLockSentinelLike>((resolve, reject) => {
          nextResolver = (mode) => {
            nextResolver = null
            if (mode === 'resolve') resolve(sentinel)
            else reject(new Error('NotAllowedError'))
          }
        })
      },
    },
  }

  const document: WakeLockDocumentLike = {
    get visibilityState() {
      return visibilityState
    },
    addEventListener(_type, listener) {
      docListeners.add(listener)
    },
    removeEventListener(_type, listener) {
      docListeners.delete(listener)
    },
  }

  const target: WakeLockActivityTargetLike = {
    addEventListener(type, listener) {
      let set = targetListeners.get(type)
      if (!set) {
        set = new Set()
        targetListeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type, listener) {
      targetListeners.get(type)?.delete(listener)
    },
  }

  const flushMicrotasks = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  const advance = async (ms: number) => {
    currentTime += ms
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, entry]) => entry.runAt <= currentTime)
        .sort((a, b) => a[1].runAt - b[1].runAt)
      if (!due.length) break
      const [id, entry] = due[0]
      timers.delete(id)
      entry.cb()
      await flushMicrotasks()
    }
  }

  const dispatch = (type: string) => {
    for (const fn of [...(targetListeners.get(type) ?? [])]) fn()
  }

  const setVisibility = (next: DocumentVisibilityState) => {
    visibilityState = next
    for (const fn of [...docListeners]) fn()
  }

  const controller = createScreenWakeLockController({
    navigator,
    document,
    target,
    now: () => currentTime,
    setTimeout: (cb, ms) => {
      const id = nextTimerId++
      timers.set(id, { runAt: currentTime + ms, cb })
      return id as unknown as ReturnType<typeof globalThis.setTimeout>
    },
    clearTimeout: (id) => {
      timers.delete(id as unknown as number)
    },
  })

  return {
    controller,
    sentinels,
    get requestCount() {
      return requestCount
    },
    get activeTimerCount() {
      return timers.size
    },
    get listenerCount() {
      return docListeners.size + [...targetListeners.values()].reduce((sum, set) => sum + set.size, 0)
    },
    setDeferRequests(value: boolean) {
      deferRequests = value
    },
    rejectNextRequest() {
      rejectNext = true
    },
    resolvePending(mode: 'resolve' | 'reject' = 'resolve') {
      assert.ok(nextResolver, 'expected an in-flight wakeLock.request call')
      nextResolver(mode)
    },
    advance,
    dispatch,
    setVisibility,
    flushMicrotasks,
  }
}

test('acquires native screen wake lock while reading, extends on activity, and auto-releases after timeout', async () => {
  const h = createHarness()
  assert.equal(h.controller.supported, true)

  h.controller.update({ active: true, minutes: 30 })
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 1)
  assert.equal(h.sentinels[0].released, false)

  // Activity at 20 min pushes the 30-minute deadline out to 50 min.
  await h.advance(20 * 60_000)
  assert.equal(h.sentinels[0].released, false)
  h.dispatch('pointerdown')
  await h.advance(20 * 60_000)
  assert.equal(h.sentinels[0].released, false)

  // Another 10 min of inactivity (30 min since last activity) releases the lock.
  await h.advance(10 * 60_000)
  assert.equal(h.sentinels[0].released, true)
  assert.equal(h.activeTimerCount, 0)

  // Returning to read (touch/scroll) re-acquires a fresh lock and timer.
  h.dispatch('wheel')
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 2)
  assert.equal(h.sentinels[1].released, false)

  h.controller.destroy()
  await h.flushMicrotasks()
  assert.equal(h.sentinels[1].released, true)
  assert.equal(h.listenerCount, 0)
})

test('releases lock immediately and removes listeners when turned off or leaving the reader', async () => {
  const h = createHarness()
  h.controller.update({ active: true, minutes: 5 })
  await h.flushMicrotasks()
  assert.equal(h.sentinels[0].released, false)
  assert.ok(h.listenerCount > 0)

  // Switching to Follow system (0) releases immediately and ignores subsequent taps.
  h.controller.update({ active: true, minutes: 0 })
  await h.flushMicrotasks()
  assert.equal(h.sentinels[0].released, true)
  assert.equal(h.listenerCount, 0)
  assert.equal(h.activeTimerCount, 0)
  h.dispatch('pointerdown')
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 1)

  // Re-enabling acquires a lock; returning to shelf (active: false) releases immediately.
  h.controller.update({ active: true, minutes: 10 })
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 2)
  assert.equal(h.sentinels[1].released, false)
  h.controller.update({ active: false, minutes: 10 })
  await h.flushMicrotasks()
  assert.equal(h.sentinels[1].released, true)
  assert.equal(h.listenerCount, 0)
})

test('handles visibility changes, system releases, rejected requests, and in-flight cancellation safely', async () => {
  const h = createHarness()

  // 1. Rejection (e.g. Low Power Mode) fails silently and retries on next gesture, not scroll.
  h.rejectNextRequest()
  h.controller.update({ active: true, minutes: 5 })
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 1)
  h.dispatch('wheel')
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 1)
  h.dispatch('pointerdown')
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 2)
  assert.equal(h.sentinels[0].released, false)

  // 2. Tab hidden releases lock and clears timer; returning to visible re-acquires.
  h.setVisibility('hidden')
  await h.flushMicrotasks()
  assert.equal(h.sentinels[0].released, true)
  assert.equal(h.activeTimerCount, 0)
  h.setVisibility('visible')
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 3)
  assert.equal(h.sentinels[1].released, false)

  // 3. System-initiated release clears internal sentinel so next gesture can re-acquire.
  h.sentinels[1].triggerSystemRelease()
  h.dispatch('keydown')
  await h.flushMicrotasks()
  assert.equal(h.requestCount, 4)
  assert.equal(h.sentinels[2].released, false)

  // 4. In-flight request resolving after deactivation releases the sentinel instead of leaking.
  h.controller.update({ active: false, minutes: 5 })
  await h.flushMicrotasks()
  h.setDeferRequests(true)
  h.controller.update({ active: true, minutes: 5 })
  assert.equal(h.requestCount, 5)
  h.controller.update({ active: false, minutes: 5 })
  h.resolvePending('resolve')
  await h.flushMicrotasks()
  assert.equal(h.sentinels[3].released, true)
})

test('unsupported browsers stay clean no-ops', () => {
  assert.equal(isScreenWakeLockSupported({}), false)
  const controller = createScreenWakeLockController({ navigator: {}, document: null, target: null })
  assert.equal(controller.supported, false)
  controller.update({ active: true, minutes: 30 })
  controller.markActivity()
  controller.destroy()
})
