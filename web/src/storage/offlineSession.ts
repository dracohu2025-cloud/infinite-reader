import type { User } from '../api/auth.ts'
import { ApiError } from '../api/http.ts'

const USER_KEY = 'ir:offline-user:v1'

interface StoredOfflineUser {
  id: string
  email: string
  name: string | null
  avatar_url: string | null
  can_view_cost_debug: boolean
  savedAt: number
}

export function isBrowserOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false
}

export function isOfflineNetworkError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 0
  if (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError')) return true
  return err instanceof TypeError
}

export function saveOfflineUser(user: User): void {
  if (typeof localStorage === 'undefined') return
  try {
    const payload: StoredOfflineUser = {
      id: user.id,
      email: user.email,
      name: user.name ?? null,
      avatar_url: user.avatar_url ?? null,
      can_view_cost_debug: Boolean(user.can_view_cost_debug),
      savedAt: Date.now(),
    }
    localStorage.setItem(USER_KEY, JSON.stringify(payload))
  } catch {
    /* Private mode or storage quota: online reading still works. */
  }
}

export function loadOfflineUser(): User | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(USER_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredOfflineUser> | null
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id || typeof parsed.email !== 'string' || !parsed.email) {
      return null
    }
    return {
      id: parsed.id,
      email: parsed.email,
      name: typeof parsed.name === 'string' ? parsed.name : null,
      avatar_url: typeof parsed.avatar_url === 'string' ? parsed.avatar_url : null,
      can_view_cost_debug: Boolean(parsed.can_view_cost_debug),
    }
  } catch {
    return null
  }
}

export function clearOfflineUser(): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(USER_KEY)
  } catch {
    /* Ignore unavailable storage. */
  }
}
