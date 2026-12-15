import type { ComponentType } from 'react'
import type { AtlasMapProps } from './AtlasMap'

let atlasMapPromise: Promise<ComponentType<AtlasMapProps>> | null = null

/** Load the lazy MapLibre globe module once and clear failed imports so retries can recover. */
export function loadAtlasMap(): Promise<ComponentType<AtlasMapProps>> {
  return (atlasMapPromise ??= import('./AtlasMap')
    .then((mod) => mod.default)
    .catch((err) => {
      atlasMapPromise = null
      throw err
    }))
}

/** Begin fetching the globe chunk on pointer/focus intent before the click event finishes. */
export function preloadAtlasMap(): void {
  void loadAtlasMap().catch(() => undefined)
}
